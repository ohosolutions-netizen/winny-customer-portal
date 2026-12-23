// ─────────────────────────────────────────────────────────────────────────
// Portal + CRM async layer — copied VERBATIM from the original widget.
// EXACT endpoints/forms preserved: Portal_CRM_Request via CREATOR.DATA.addRecords
// / CREATOR.API.addRecord / invokeUrl REST; Deluge poll via getRecordById;
// CRM v8 REST + CRM SDK lookups; hydrate from CRM/Deluge responses.
// Mechanical changes only:
//   • `applicationData = blankApplication()` → replaceApplicationData(...)
//   • renderDashboard()/renderStepper()/renderDeal() → requestRender()
// ─────────────────────────────────────────────────────────────────────────
import { CONFIG, packageCatalog } from "../config/config.js";
import { applicationData, state, blankApplication, replaceApplicationData } from "../store/runtime.js";
import { mergeDeep, safeJsonParse, uid } from "../lib/utils.js";
import { toast, showLoader, hideLoader, requestRender } from "../lib/ui.js";
import {
  hasZohoTransport, hasCreatorRestTransport, canUseCrmSdk, getZohoTransportDiagnostics,
  crmRest, crmGetRecords, getResponseRows, readZohoId, readZohoValue,
  compareCreatedTimeDesc, getCreatorRecordId, getLoggedInEmail
} from "./zoho.js";
import {
  hasApplicationInfo, isFullyPaidStatus, syncCustomerToTraveller,
  getSelectedServiceNames, deriveTravellerRelationship
} from "../core/derive.js";
import { isAdultTraveller } from "../core/terms.js";
import { getGoalDefinition } from "../core/catalog.js";
import {
  saveDraft, getDraftIndexKey, draftsToApplicationCards, loadApplicationDraftIndex,
  loadHiddenApplicationKeys, saveHiddenApplicationKeys
} from "../core/drafts.js";
import { checkExternalQuestionnaireSubmission } from "./questionnaire.js";
import { deriveQuestionnaireUnits } from "../core/questionnaire.js";

    // ── submit + poll (Portal_CRM_Request bridge) ──
    async function submitPortalCrmRequest(requestType, requestContext = {}) {
      const isPortalReadRequest =
  requestType === "Get Applications" ||
  requestType === "Get Application Details";
// For "Get Application Details", prefer the application's own CRM contact
// email (passed via requestContext) over the portal session's login email.
// This handles: coordinator opening another customer's app, user changing
// email after creating the application, or multi-login scenarios.
const requestEmail = isPortalReadRequest
  ? (requestContext.appCustomerEmail || applicationData.crmSync.loggedInEmail || applicationData.customer.email || "")
  : (applicationData.customer.email || applicationData.crmSync.loggedInEmail || "");
      const requestDealId = requestContext.crmDealId !== undefined
        ? String(requestContext.crmDealId || "").trim()
        : String(applicationData.deal.crmDealId || "").trim();
      const requestApplicationNumber = requestContext.applicationNumber !== undefined
        ? String(requestContext.applicationNumber || "").trim()
        : String(applicationData.applicationId || "").trim();
      const selectedServiceType =
        getGoalDefinition(applicationData.deal.serviceTypeKey || applicationData.deal.goal)?.crmLabel ||
        applicationData.deal.goal ||
        "";
      const payload = {
        customer: {
          ...applicationData.customer,
          email: requestEmail,
          coordinator: applicationData.customer.coordinator || null
        },
        deal: {
          ...applicationData.deal,
          // Strip large client-only HTML blobs — they break Deluge's JSON parser
          agreementHtml: undefined,
          agreementHtmlByCountry: undefined,
          agreementHtmlByTraveller: undefined,
          // When the CRM deal destination is a zone name ("Schengen") rather than
          // a real CRM country record, the caller passes the resolved specific country
          // so Deluge's "Create Applications" function can look it up successfully.
          ...(requestContext.resolvedDestination && {
            destination: requestContext.resolvedDestination
          }),
          crmDealId: requestDealId,
          serviceNames:   getSelectedServiceNames(),
          serviceType:    selectedServiceType,
          Service_Type:   selectedServiceType,
          // Persist family membership separately from traveller CRM fields so
          // application hydration can rebuild the same family cards.
          travellerFamilyGroups: Object.fromEntries(
            applicationData.deal.travellers.map((traveller) => [
              traveller.id,
              traveller.familyId || "family-1"
            ])
          ),
          travellers: applicationData.deal.travellers.map((traveller) => {
            const crmTraveller = { ...traveller };
            delete crmTraveller.familyId;
            return {
              ...crmTraveller,
              local_id: traveller.id || "",
              crm_id: traveller.crmId || "",
              CRM_Traveller_ID: traveller.crmId || "",
              Date_of_Birth: traveller.dob || "",
              Email: traveller.email || "",
              Mobile: traveller.mobile || "",
              serviceType: selectedServiceType,
              Service_Type: selectedServiceType,
              // Store family group so CRM-side reads can reconstruct grouping
              // without relying on the savedPayload snapshot.
              Family_Group: (traveller.familyId || "family-1").slice(0, 30),
              Age_Group: traveller.dob ? (isAdultTraveller(traveller) ? "Adult" : "Minor") : "",
              relationship: deriveTravellerRelationship(
                traveller,
                applicationData.deal.travellers
              ),
              Traveller_Relation:
                deriveTravellerRelationship(traveller, applicationData.deal.travellers) ||
                (["Friend", "Colleague"].includes(traveller.type) ? "Other" : "")
            };
          }),
          // Include CRM Product IDs for each selected service
          selectedCrmProductIds: applicationData.deal.selectedServices.map((id) => {
            const pkg = packageCatalog.find((p) => p.id === id);
            return pkg ? (pkg.crmId || pkg.id) : id;
          }),
          // Pre-serialized basket so Deluge can store it verbatim to CRM
          // without needing to re-serialize a Map/List on the Deluge side.
          serviceBasketJson: JSON.stringify(applicationData.deal.serviceBasket || [])
               },
                payment: applicationData.payment,
        questionnaire: applicationData.questionnaire,
        cifRecords: applicationData.cifRecords || {},
        ...(requestContext.extra ? { extra: requestContext.extra } : {})
      };

      // Exact field names from Portal_CRM_Request form (verified via MCP)
      const recordData = {
        Request_Type:       requestType,
        Status:             "Pending",
        Application_Number: requestApplicationNumber,
        Customer_Email:     requestEmail,
        CRM_Contact_ID:     applicationData.deal.crmContactId || "",
        CRM_Deal_ID:        requestDealId,   // ← key: lets Deluge update vs create
        Payload:            JSON.stringify(payload)
      };

      console.log(`[Winny] Submitting ${requestType} | DealID: ${recordData.CRM_Deal_ID || "new"}`);

      // If the SDK hasn't initialised yet, wait up to 6s for it to appear
      // (race condition: 300ms wait in initZoho() is sometimes not enough on slow connections)
      if (!window.ZOHO?.CREATOR?.DATA?.addRecords && !window.ZOHO?.CREATOR?.API?.addRecord && !window.ZOHO?.CREATOR?.API?.invokeUrl) {
        console.warn("[Winny] SDK not ready at submit time — waiting up to 6s...");
        for (let i = 0; i < 12; i++) {
          await new Promise(r => setTimeout(r, 500));
          if (window.ZOHO?.CREATOR?.DATA?.addRecords || window.ZOHO?.CREATOR?.API?.addRecord || window.ZOHO?.CREATOR?.API?.invokeUrl) {
            console.log(`[Winny] SDK became available after ${(i + 1) * 500}ms`);
            break;
          }
        }
      }

      // ── Transport 1: CREATOR.DATA.addRecords (SDK v2 — correct for portal) ─
      if (window.ZOHO?.CREATOR?.DATA?.addRecords) {
        console.log("[Winny] Transport 1: CREATOR.DATA.addRecords (SDK v2)");
        try {
          const res = await ZOHO.CREATOR.DATA.addRecords({
            app_name:  CONFIG.creator.appLinkName,
            form_name: CONFIG.creator.formLinkNames.portalCrmRequest,
            payload:   { data: recordData }
          });
          console.log("[Winny] Transport 1 response:", JSON.stringify(res));
          if (res?.code === 3000) {
            return res?.data?.ID || res?.data?.id || null;
          }
          // code 3001 = validation error — log the exact error for debugging
          const errMsg = Array.isArray(res?.error) ? res.error.join(", ") : (res?.message || JSON.stringify(res));
          throw new Error(`Creator validation error (${res?.code}): ${errMsg}`);
        } catch (e) {
          // ZOHO SDK sometimes throws plain objects (not Error instances).
          // Normalise so callers always get error.message.
          const eMsg = e instanceof Error
            ? e.message
            : (e?.message || e?.Error_Message || (typeof e === 'string' ? e : JSON.stringify(e)) || "addRecords failed");
          console.error("[Winny] Transport 1 failed:", eMsg);
          throw e instanceof Error ? e : new Error(eMsg);
        }
      }

      // ── Transport 2: CREATOR.API.addRecord (SDK v1 — appName/formName camelCase) ─
      // SDK v1 uses appName + formName (NOT appLinkName/formLinkName)
      if (window.ZOHO?.CREATOR?.API?.addRecord) {
        console.log("[Winny] Transport 2: CREATOR.API.addRecord (SDK v1)");
        try {
          const res = await ZOHO.CREATOR.API.addRecord({
            appName:  CONFIG.creator.appLinkName,                        // ← appName in v1
            formName: CONFIG.creator.formLinkNames.portalCrmRequest,     // ← formName in v1
            data:     { data: recordData }
          });
          console.log("[Winny] Transport 2 response:", JSON.stringify(res));
          if (res?.code === 3000) {
            return res?.data?.ID || res?.data?.id || null;
          }
          throw new Error(`addRecord returned code ${res?.code}: ${res?.message || JSON.stringify(res)}`);
        } catch (e) {
          console.warn("[Winny] Transport 2 failed:", e.message || e);
        }
      }

      // ── Transport 3: invokeUrl REST ───────────────────────────────────────
      if (window.ZOHO?.CREATOR?.API?.invokeUrl) {
        console.log("[Winny] Transport 3: CREATOR.API.invokeUrl REST");
        try {
          const res = await ZOHO.CREATOR.API.invokeUrl({
            url:            `https://creator.zoho.in/api/v2/${CONFIG.creator.appOwner}/${CONFIG.creator.appLinkName}/form/${CONFIG.creator.formLinkNames.portalCrmRequest}`,
            type:           "POST",
            connectionName: CONFIG.crmConnectionName,
            headers:        { "Content-Type": "application/json" },
            data:           JSON.stringify({ data: recordData })
          });
          console.log("[Winny] Transport 3 response:", JSON.stringify(res));
          return getCreatorRecordId(res);
        } catch (e) {
          console.warn("[Winny] Transport 3 failed:", e.message || e);
          throw e;
        }
      }

      // ── Last resort: local only ───────────────────────────────────────────
      console.warn("[Winny] No transport available — local only.", getZohoTransportDiagnostics());
      saveDraft(false);
      toast("Saved locally. Zoho unavailable — please contact support.");
      return null;
    }

    async function pollCreatorRecord(recordId, maxAttempts = 10, intervalMs = 2000) {
      if (!recordId) return { Status: "Success" };  // local-only fallback

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        await new Promise(resolve => setTimeout(resolve, intervalMs));

        try {
          let record = null;

          // SDK v2: CREATOR.DATA.getRecordById
          // params: app_name (optional), report_name, id
          // response: { code: 3000, data: { Status: "...", CRM_Deal_ID: "...", ... } }
          if (window.ZOHO?.CREATOR?.DATA?.getRecordById) {
            const res = await ZOHO.CREATOR.DATA.getRecordById({
              app_name:    CONFIG.creator.appLinkName,
              report_name: CONFIG.creator.reportLinkName,
              id:          recordId
            });
            console.log(`[Winny] Poll ${attempt} raw response:`, JSON.stringify(res));
            if (res?.code === 3000) {
              record = res?.data || null;
            }
          }
          // SDK v1 fallback — uses appName/reportName camelCase
          else if (window.ZOHO?.CREATOR?.API?.getRecordById) {
            const res = await ZOHO.CREATOR.API.getRecordById({
              appName:    CONFIG.creator.appLinkName,
              reportName: CONFIG.creator.reportLinkName,
              id:         recordId
            });
            record = res?.data || res;
          }

          if (!record) continue;

          const status = record.Status || record.status || "";
          console.log(`[Winny] Poll attempt ${attempt}: Status = ${status}`);

          if (status !== "Pending" && status !== "Processing") {
            return record;   // Done — Success or Failed
          }
        } catch (e) {
          console.warn(`[Winny] Poll attempt ${attempt} error:`, e.message || e);
        }
      }

      // Timed out — throw so callers can handle it properly
      console.warn("[Winny] Poll timed out after", maxAttempts, "attempts.");
      throw new Error("Operation timed out. Please try again.");
    }

    // ── portal load + application details ──
    async function loadPortalCustomerData() {
  const applicationIdAtLoadStart = String(
    applicationData.applicationId || ""
  );
  const loggedInEmail = await getLoggedInEmail();
      if (!loggedInEmail) { toast("Could not detect the logged-in portal email. Continue with manual details."); return; }
      applicationData.crmSync.loggedInEmail = loggedInEmail;
      if (!applicationData.customer.email) applicationData.customer.email = loggedInEmail;
      state.localApplicationDrafts = loadApplicationDraftIndex();
      if (!hasZohoTransport()) return;
      showLoader("Loading your application details...");
     try {
        // findContactByEmail / findDealsForContact rely on direct CRM SDK
        // transport (hasCreatorRestTransport / canUseCrmSdk) which is NOT
        // available inside this Creator portal widget context — both always
        // return false here, so that path is effectively dead code. The
        // Deluge "Get Applications" bridge is the only transport that
        // reliably reaches CRM from here, so it's now the single source of
        // truth for both hydration and pruning, regardless of whether the
        // direct contact lookup below succeeds.
const { success: requestSucceeded, deals: requestDeals } = await fetchApplicationsViaPortalRequest();
        if (requestSucceeded) {
          pruneStaleLocalDrafts(requestDeals);
          // If the user previously "removed" all cards but the deals still exist
          // in CRM, the hidden-keys list would filter every card and show a blank
          // dashboard. Un-hide any deal that CRM confirms still belongs to this user.
          if (requestDeals.length) {
            try {
              const validIds = new Set(requestDeals.map((d) => String(d.id || d.ID || "")).filter(Boolean));
              const hidden = loadHiddenApplicationKeys();
              let changed = false;
              hidden.forEach((key) => {
                if (key.startsWith("deal:") && validIds.has(key.slice(5))) {
                  hidden.delete(key);
                  changed = true;
                }
              });
              if (changed) saveHiddenApplicationKeys(hidden);
            } catch (e) {}
          }
        } else {
          console.warn("[Winny] Skipping stale-draft pruning — could not confirm current CRM state.");
        }
        state.portalApplications = requestDeals.map(applicationCardFromDeal);
        await enrichMissingApplicationNumbers(state.portalApplications);

// The user may have started a new application while CRM data was loading.
// Keep the application cards, but do not hydrate the old deal into the new application.
if (
  String(applicationData.applicationId || "") !==
  applicationIdAtLoadStart
) {
  console.log(
    "[Winny] Skipping stale initial CRM hydration because the active application changed."
  );
  return;
}

const contact = await findContactByEmail(loggedInEmail);
        if (!contact) {
          if (requestDeals.length) {
            await loadApplicationCardsFromDeals(requestDeals);

            // Get Applications returns deal-level fields only — no contact/traveller data.
            // Fetch full details for the active deal (or fall back to the most recent)
            // so customer fields and travellers are populated from the CRM Contact.
            // Prefer the deal the user already had open (from localStorage) to avoid
            // showing a different application's data when the user has multiple deals.
            const savedDealId = String(applicationData.deal.crmDealId || "").trim();
            const targetDeal = (savedDealId && requestDeals.find((d) => String(d.id || d.ID || "") === savedDealId))
              ? savedDealId
              : String(requestDeals[0]?.id || requestDeals[0]?.ID || "");

            if (targetDeal) {
              try {
                const details = await fetchApplicationDetailsViaPortalRequest(targetDeal);
                // Abort if the user switched to a different application while this was loading.
                // Compare the deal we fetched for against the current active deal —
                // openApplication() updates crmDealId immediately so this reliably detects a switch.
                if (String(applicationData.deal.crmDealId || "").trim() !== targetDeal) return;
                if (details) {
                  hydrateApplicationDetails(details);
                  // Sync traveller type/relationship from CRM — the savedPayload may have
                  // a stale generic type (e.g. "Additional Traveller") if CRM was updated
                  // manually after the application was originally saved.
                  const _dealIdForSync = applicationData.deal.crmDealId || targetDeal;
                  if (_dealIdForSync) {
                    findTravellersForDeal(_dealIdForSync)
                      .then(freshRows => {
                        if (freshRows.length) {
                          reconcileTravellerCrmRows(freshRows);
                          requestRender();
                        }
                      })
                      .catch(e => console.warn("[Winny] Traveller CRM sync failed:", e));
                  }
                  // If traveller submitted via external link, detect and mark as completed.
                  // Always run even when questionnaireCompleted is set — the function itself
                  // skips only when every per-traveller slot is individually confirmed.
                  if (applicationData.deal.crmDealId) {
                    checkExternalQuestionnaireSubmission(applicationData.deal.crmDealId)
                      .then(changed => { if (changed) requestRender(); })
                      .catch(err => console.warn("[Winny] External questionnaire check failed:", err));
                  }
                  // If no travellers were in CRM, seed a primary applicant from the contact
                  if (!(applicationData.deal.travellers || []).length && applicationData.customer.email) {
                    applicationData.deal.travellers = [{
                      id: uid("t"),
                      crmId: "",
                      familyId: "family-1",
                      type: "Primary Applicant",
                      firstName: applicationData.customer.firstName || "",
                      lastName: applicationData.customer.lastName || "",
                      dob: "",
                      relationship: "Self",
                      nationality: applicationData.customer.nationality || "Indian",
                      email: applicationData.customer.email || "",
                      mobile: applicationData.customer.mobile || "",
                      serviceType: applicationData.deal.goal || ""
                    }];
                  }
                }
              } catch (e) {
                console.warn("[Winny] Could not hydrate contact details from CRM deal:", e);
              }
            }
            toast("Your application details have been loaded.");
          } else if (requestSucceeded) {
            toast("No account found for this email. Your details will be saved when you proceed.");
          }
          return;
        }
        hydrateCustomerFromContact(contact);
        const contactId = contact.id || contact.ID;
        applicationData.deal.crmContactId = contactId || applicationData.deal.crmContactId;
        const savedDealId = String(applicationData.deal.crmDealId || "").trim();
        const directDeals = contactId ? await findDealsForContact(contactId) : [];
        const relatedDeals = directDeals.length ? directDeals : requestDeals;
        const latestDeal = savedDealId
          ? relatedDeals.find((deal) => String(deal.id || deal.ID || "") === savedDealId) || await findDealById(savedDealId)
          : relatedDeals[0] || null;
        if (latestDeal) {
          hydrateDealFromCrm(latestDeal);
          const dealId = latestDeal.id || latestDeal.ID;
          if (dealId) {
            applicationData.deal.crmDealId = dealId;
            const travellers = await findTravellersForDeal(dealId);
            if (travellers.length) hydrateTravellersFromCrm(travellers);
          }
          toast("Your latest application has been loaded.");
        } else {
          toast("Account found. No application linked yet.");
        }
      } catch (error) {
        console.error(error);
        applicationData.crmSync.lastError = error.message || "CRM load failed";
        toast("Could not load your application. Please try refreshing.");
      } finally {
        applicationData.crmSync.lastSyncAt = new Date().toISOString();
        hideLoader();
      }
    }

    async function loadApplicationCardsFromDeals(deals) {
      const existingNumbers = new Map(
        (state.portalApplications || [])
          .filter((app) => app?.dealId && app?.applicationId)
          .map((app) => [String(app.dealId), String(app.applicationId)])
      );
      state.portalApplications = deals.map((deal) => {
        const card = applicationCardFromDeal(deal);
        if (!card.applicationId && existingNumbers.has(card.dealId)) {
          card.applicationId = existingNumbers.get(card.dealId);
        }
        return card;
      });
      // Prefer the deal the user had previously active (from localStorage) so
      // opening the portal always restores the same deal, not just the newest.
      const savedDealId = String(applicationData.deal.crmDealId || "").trim();
      const activeDeal = (savedDealId && deals.find((d) => String(d.id || d.ID || "") === savedDealId))
        || deals[0]
        || null;
      if (!activeDeal || hasApplicationInfo()) return;
      hydrateDealFromCrm(activeDeal);
      const dealId = activeDeal.id || activeDeal.ID;
      if (dealId) applicationData.deal.crmDealId = dealId;
    }

    // Returns { success, deals }. success=false means the request itself
    // failed or timed out — an empty deals list in that case must NOT be
    // trusted as "customer has zero applications," since a network hiccup
    // looks identical to a genuinely empty result otherwise.
    async function fetchApplicationsViaPortalRequest() {
      if (!window.ZOHO?.CREATOR?.DATA?.addRecords) return { success: false, deals: [] };
      try {
        const creatorRecordId = await submitPortalCrmRequest("Get Applications");
        if (!creatorRecordId) return { success: false, deals: [] };
        const processedRecord = await pollCreatorRecord(creatorRecordId, 6, 1200);
        if (processedRecord.Status === "Failed" || processedRecord._timedOut) {
          console.warn("[Winny] Get Applications did not confirm success:", processedRecord);
          return { success: false, deals: [] };
        }
        const rows = parseApplicationsResponse(processedRecord);
        return { success: true, deals: rows.sort(compareCreatedTimeDesc) };
      } catch (error) {
        console.warn("Portal application request failed", error);
        return { success: false, deals: [] };
      }
    }
    async function fetchApplicationDetailsViaPortalRequest(dealId, options = {}) {
  const normalizedDealId = String(dealId || "").trim();
  if (!normalizedDealId) return null;

  const mutateActiveApplication = options.mutateActiveApplication !== false;
  if (mutateActiveApplication) {
    applicationData.deal.crmDealId = normalizedDealId;
  }

  const requestContext = { crmDealId: normalizedDealId };
  if (options.applicationNumber !== undefined) {
    requestContext.applicationNumber = options.applicationNumber;
  } else if (!mutateActiveApplication) {
    requestContext.applicationNumber = "";
  }
  // Pass the application's own CRM contact email when the caller supplies it.
  // The Deluge ownership check compares this against deal.Contact.Email, so
  // using the login-session email fails when the user changed their email or
  // when a coordinator opens another customer's application.
  if (options.appCustomerEmail) {
    requestContext.appCustomerEmail = options.appCustomerEmail;
  }
  const requestId = await submitPortalCrmRequest(
    "Get Application Details",
    requestContext
  );
  if (!requestId) {
    throw new Error("Could not create the application-details request.");
  }

  const result = await pollCreatorRecord(
    requestId,
    options.maxAttempts || 15,
    options.intervalMs || 1200
  );

  if (result._timedOut) {
    throw new Error("Application-details request timed out.");
  }

  if (result.Status === "Failed") {
    throw new Error(
      result.Error_Message || "Application details could not be loaded."
    );
  }

  const raw =
    result.CRM_Response ||
    result.crmResponse ||
    "";

  const parsed =
    typeof raw === "string"
      ? safeJsonParse(raw)
      : raw;

  if (!parsed || typeof parsed !== "object" || !parsed.deal) {
    throw new Error("Application-details response was empty or invalid.");
  }

  return parsed;
}

function readApplicationNumber(record) {
  if (!record || typeof record !== "object") return "";
  return String(
    readZohoValue(record.Application_Number) ||
    readZohoValue(record.applicationNumber) ||
    readZohoValue(record.application_number) ||
    readZohoValue(record.Application_ID) ||
    readZohoValue(record.applicationId) ||
    ""
  ).trim();
}

function extractApplicationNumberFromDetails(details) {
  if (!details || typeof details !== "object") return "";

  const savedPayloadSource =
    details.savedPayload ??
    details.saved_payload ??
    details.Payload ??
    details.payload ??
    {};
  const parsedSavedPayload = typeof savedPayloadSource === "string"
    ? safeJsonParse(savedPayloadSource)
    : savedPayloadSource;
  const savedPayload = parsedSavedPayload && typeof parsedSavedPayload === "object"
    ? parsedSavedPayload
    : {};

  // Match hydrateApplicationDetails(): the current CRM Deal value is the
  // authoritative value, with the saved application snapshot as a fallback.
  return (
    readApplicationNumber(details.deal) ||
    readApplicationNumber(savedPayload) ||
    readApplicationNumber(savedPayload.deal) ||
    readApplicationNumber(details)
  );
}

async function enrichMissingApplicationNumbers(cards) {
  const pendingCards = (cards || []).filter(
    (card) => card?.dealId && !card?.applicationId
  );
  if (!pendingCards.length || !hasZohoTransport()) return;

  // The Creator bridge is rate-limited in the live iframe. Two workers keep
  // initial loading bounded without flooding it for customers with many deals.
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < pendingCards.length) {
      const card = pendingCards[nextIndex++];
      try {
        const details = await fetchApplicationDetailsViaPortalRequest(card.dealId, {
          mutateActiveApplication: false,
          maxAttempts: 6,
          intervalMs: 1000
        });
        const applicationNumber = extractApplicationNumberFromDetails(details);
        if (applicationNumber) card.applicationId = applicationNumber;
      } catch (error) {
        console.warn(
          `[Winny] Could not preload the application number for Deal ${card.dealId}:`,
          error
        );
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(2, pendingCards.length) }, () => worker())
  );
}

function hydrateApplicationDetails(details) {
  if (!details) return;

  const existingFamilyByTravellerId = new Map();
  const existingFamilyByCrmId = new Map();
  (applicationData.deal.travellers || []).forEach((traveller) => {
    if (!traveller.familyId) return;
    if (traveller.id) existingFamilyByTravellerId.set(String(traveller.id), traveller.familyId);
    if (traveller.crmId) existingFamilyByCrmId.set(String(traveller.crmId), traveller.familyId);
  });

  const savedPayloadSource =
    details.savedPayload ??
    details.saved_payload ??
    details.Payload ??
    details.payload ??
    {};
  const parsedSavedPayload = typeof savedPayloadSource === "string"
    ? safeJsonParse(savedPayloadSource)
    : savedPayloadSource;
  const savedPayload = parsedSavedPayload && typeof parsedSavedPayload === "object"
    ? parsedSavedPayload
    : {};

  if (savedPayload.applicationId) {
    applicationData.applicationId = String(savedPayload.applicationId);
  }

  // Restore the complete snapshot stored during Payment Complete.
  if (savedPayload.customer) {
    applicationData.customer = mergeDeep(
      applicationData.customer || {},
      savedPayload.customer
    );
  }

  if (savedPayload.deal) {
    // Snapshot per-traveller fields that mergeDeep would lose: it replaces arrays
    // wholesale, so the older Creator savedPayload (saved at Payment Complete, before
    // subsequent syncs) overwrites crmId values and agreementSigned state.
    // Key by local id AND crmId so we can match after the array is replaced.
    const travellerSnapshot = new Map(); // local id → { crmId, agreementSigned, agreementSignedAt, qFillMode, qToken, qLinkSent, qCreatorRecordId, docToken, docLinkSent }
    (applicationData.deal.travellers || []).forEach((t) => {
      const entry = {
        crmId: t.crmId || "",
        agreementSigned: t.agreementSigned || false,
        agreementSignedAt: t.agreementSignedAt || "",
        qFillMode: t.qFillMode || "",
        qToken: t.qToken || "",
        qLinkSent: t.qLinkSent || false,
        qCreatorRecordId: t.qCreatorRecordId || "",
        docToken: t.docToken || "",
        docLinkSent: t.docLinkSent || false,
      };
      if (t.id) travellerSnapshot.set(String(t.id), entry);
      if (t.crmId) travellerSnapshot.set(String(t.crmId), entry);
    });

    applicationData.deal = mergeDeep(
      applicationData.deal || {},
      savedPayload.deal
    );

    // Restore crmId and agreement state that mergeDeep may have overwritten.
    (applicationData.deal.travellers || []).forEach((t) => {
      const snap = travellerSnapshot.get(String(t.id || "")) ||
                   travellerSnapshot.get(String(t.crmId || ""));
      if (!snap) return;
      // Restore crmId — prevents Deluge from creating duplicate CRM records
      if (!t.crmId && snap.crmId) t.crmId = snap.crmId;
      // Restore agreement signed state
      if (snap.agreementSigned) {
        t.agreementSigned = true;
        if (!t.agreementSignedAt) t.agreementSignedAt = snap.agreementSignedAt;
      }
      // Restore portal-only questionnaire link state (not in CRM/Creator snapshot)
      if (snap.qFillMode) t.qFillMode = snap.qFillMode;
      if (snap.qToken) t.qToken = snap.qToken;
      if (snap.qLinkSent) t.qLinkSent = snap.qLinkSent;
      if (snap.qCreatorRecordId) t.qCreatorRecordId = snap.qCreatorRecordId;
      // Restore portal-only document share-link state
      if (snap.docToken) t.docToken = snap.docToken;
      if (snap.docLinkSent) t.docLinkSent = snap.docLinkSent;
    });

    // If the saved externalPayer matches the primary applicant, the payer fields
    // contain the customer's own contact data — not a real third-party payer.
    // Reset to a blank "primary" state so the someone-else form opens clean.
    {
      const _ep = applicationData.deal.externalPayer || {};
      const _pt = (applicationData.deal.travellers || []).find(t => t.type === "Primary Applicant") || {};
      const _ptName  = `${_pt.firstName || ""} ${_pt.lastName || ""}`.trim().toLowerCase();
      const _ptEmail = (_pt.email || applicationData.customer?.email || "").toLowerCase().trim();
      const _epName  = String(_ep.name  || "").toLowerCase().trim();
      const _epEmail = String(_ep.email || "").toLowerCase().trim();
      const _isSelf  = (_ptName  && _epName  && _epName  === _ptName)
                    || (_ptEmail && _epEmail && _epEmail === _ptEmail);
      if (_isSelf) {
        applicationData.deal.externalPayer = { name: "", email: "", mobile: "", relation: "" };
        applicationData.deal.payerMode = "primary";
      }
    }

    const travellerFamilyGroups =
      applicationData.deal.travellerFamilyGroups &&
      typeof applicationData.deal.travellerFamilyGroups === "object"
        ? applicationData.deal.travellerFamilyGroups
        : {};

    (applicationData.deal.travellers || []).forEach((traveller) => {
      traveller.familyId =
        travellerFamilyGroups[traveller.id] ||
        existingFamilyByTravellerId.get(String(traveller.id || "")) ||
        existingFamilyByCrmId.get(String(traveller.crmId || "")) ||
        traveller.familyId ||
        "family-1";
    });
  }

      if (savedPayload.payment) {
    applicationData.payment = mergeDeep(
      applicationData.payment || {},
      savedPayload.payment
    );
  }

  if (
    savedPayload.questionnaire &&
    typeof savedPayload.questionnaire === "object"
  ) {
    applicationData.questionnaire = mergeDeep(
      applicationData.questionnaire || {},
      savedPayload.questionnaire
    );
  }

  // Per-family-group questionnaire snapshots (more recent than Payment Complete snapshot).
  // Keyed by Family_Group; family-1 merges into the main questionnaire object,
  // all others go into unitShared[familyGroup].
  if (Array.isArray(details.questionnaireSnapshots) && details.questionnaireSnapshots.length) {
    details.questionnaireSnapshots.forEach((snap) => {
      const fg = String(snap.familyGroup || "family-1");
      const rawPayload = snap.snapshotPayload;
      const parsed = typeof rawPayload === "string" ? safeJsonParse(rawPayload) : rawPayload;
      if (!parsed || typeof parsed !== "object" || !parsed.questionnaire) return;
      if (fg === "family-1") {
        applicationData.questionnaire = mergeDeep(
          applicationData.questionnaire || {},
          parsed.questionnaire
        );
      } else {
        applicationData.questionnaire.unitShared = applicationData.questionnaire.unitShared || {};
        applicationData.questionnaire.unitShared[fg] = mergeDeep(
          applicationData.questionnaire.unitShared[fg] || {},
          parsed.questionnaire
        );
      }
    });
  }

  // The customer deliberately went back to the common questions: a questionnaire snapshot must not re-lock them.
  if (savedPayload.questionnaire?.common?.submitted === false && applicationData.questionnaire?.common) {
    applicationData.questionnaire.common.submitted = false;
  }

  if (
    savedPayload.cifRecords &&
    typeof savedPayload.cifRecords === "object"
  ) {
    applicationData.cifRecords = mergeDeep(
      applicationData.cifRecords || {},
      savedPayload.cifRecords
    );
  }

  // Overlay the latest Contact and Deal values from CRM.
  if (details.contact) {
    // The CRM Contact is shared across ALL deals for this person. If another
    // deal was saved after this one, the contact's name/email/mobile reflects
    // that later deal — overwriting the savedPayload customer would show the
    // wrong person's name. Only use the live contact for name/email/mobile
    // when there is no savedPayload customer (e.g. pure CRM-created deals).
    if (!savedPayload.customer) {
      hydrateCustomerFromContact(details.contact);
    }

    applicationData.deal.crmContactId =
      String(details.contact.id || details.contact.ID || "") ||
      applicationData.deal.crmContactId;

    // Mailing address is not stored in savedPayload, so always pull from CRM.
    applicationData.customer.mailingStreet =
      readZohoValue(details.contact.Mailing_Street) ||
      applicationData.customer.mailingStreet;

    applicationData.customer.mailingCity =
      readZohoValue(details.contact.Mailing_City) ||
      applicationData.customer.mailingCity;

    applicationData.customer.mailingState =
      readZohoValue(details.contact.Mailing_State) ||
      applicationData.customer.mailingState;

    applicationData.customer.mailingZip =
      readZohoValue(details.contact.Mailing_Zip) ||
      applicationData.customer.mailingZip;

    applicationData.customer.mailingCountry =
      readZohoValue(details.contact.Mailing_Country) ||
      applicationData.customer.mailingCountry;
  }

  if (details.deal) {
    hydrateDealFromCrm(details.deal);

    const received = Number(
      readZohoValue(details.deal.Amount_Received)
    );

    const balance = Number(
      readZohoValue(details.deal.Balance_Amount)
    );

    const requested = Number(
      readZohoValue(details.deal.Payment_Requested)
    );

    if (Number.isFinite(received)) {
      applicationData.payment.paidAmount = received;
    }

    if (Number.isFinite(balance)) {
      const normalizedBalance = Math.max(balance, 0);
      applicationData.payment.balanceAmount = normalizedBalance;
      applicationData.payment.crmBalanceAmount = normalizedBalance;
    }

    if (Number.isFinite(requested) && requested > 0) {
      applicationData.payment.payableNow = requested;
    }
  }

  const crmTravellerRows =
    Array.isArray(details.travellers)
      ? details.travellers
      : [];

  /*
   * The stored Payment Complete payload contains richer traveller data.
   * Keep it and only attach current CRM record IDs. If no snapshot exists,
   * reconstruct the travellers from CRM.
   */
  if (
    !Array.isArray(applicationData.deal.travellers) ||
    !applicationData.deal.travellers.length
  ) {
    if (crmTravellerRows.length) {
      hydrateTravellersFromCrm(crmTravellerRows);
    }
  } else {
    reconcileTravellerCrmRows(crmTravellerRows);
  }

  applicationData.deal.crmDealId =
    String(details.deal?.id || details.deal?.ID || "") ||
    applicationData.deal.crmDealId;

  applicationData.deal.dealSavedToCRM = Boolean(
    applicationData.deal.crmDealId
  );

  /*
 * The Creator questionnaire record is the authoritative submission lock.
 * Once it exists for this Deal, the portal must never permit resubmission.
 */
const questionnaireStatus =
  details.questionnaire &&
  typeof details.questionnaire === "object"
    ? details.questionnaire
    : {};

const questionnaireSubmitted =
  questionnaireStatus.submitted === true ||
  String(questionnaireStatus.submitted || "")
    .trim()
    .toLowerCase() === "true";

// CIFs submitted through the emailed link, so the CIF step can show them as saved.
window.__winnyCifSubmissions = Array.isArray(details.cifSubmissions) ? details.cifSubmissions : [];

if (questionnaireSubmitted) {
  applicationData.stepStatus.anyQuestionnaireSubmitted = true;

  // Populate submittedUnits from the CRM-reported family groups so that
  // individual traveller status (✓ Submitted) reflects external submissions.
  // submittedClients: array of Client_Name values returned by the Deluge function when it
  // queries Creator server-side. More reliable than browser-side Creator API calls since
  // the portal widget API blocks most criteria.
  const submittedClients = Array.isArray(questionnaireStatus.submittedClients)
    ? questionnaireStatus.submittedClients : [];
  if (submittedClients.length > 0) {
    if (!applicationData.questionnaire.submittedUnits) applicationData.questionnaire.submittedUnits = {};
    if (!applicationData.questionnaire.submittedTravellers) applicationData.questionnaire.submittedTravellers = {};
    const allTravellers = applicationData.deal.travellers || [];
    const allUnitsForMatch = deriveQuestionnaireUnits();
    submittedClients.forEach(clientName => {
      const nameLower = String(clientName || "").trim().toLowerCase();
      if (!nameLower) return;
      const matched = allTravellers.find(t => {
        // Additional travellers store name in t.name/t.Name; primary uses firstName+lastName
        const tFull = String(t.name || t.Name || "").trim().toLowerCase();
        const tBuilt = `${t.firstName || ""} ${t.lastName || ""}`.trim().toLowerCase();
        const tName = tFull || tBuilt;
        return tName && (tName === nameLower || nameLower.includes(tName) || tName.includes(nameLower));
      });
      if (matched?.id) {
        // Mark by traveller id for unit-level promotion below
        applicationData.questionnaire.submittedUnits[matched.id] = true;
        // Also set submittedTravellers[familyId][travIdx] for the per-row display
        if (matched.familyId) {
          const unit = allUnitsForMatch.find(u => u.familyId === matched.familyId);
          if (unit) {
            const travIdx = unit.travellers.findIndex(t => t.id === matched.id);
            if (travIdx !== -1) {
              if (!applicationData.questionnaire.submittedTravellers[matched.familyId]) {
                applicationData.questionnaire.submittedTravellers[matched.familyId] = {};
              }
              applicationData.questionnaire.submittedTravellers[matched.familyId][travIdx] = true;
            }
          }
        }
      }
    });
  }

  // The server reads Data_Sharing_Consent from every questionnaire record (portal users can't
  // see link-submitted records themselves), keyed by family group.
  const serverConsents = questionnaireStatus.consents;
  if (serverConsents && typeof serverConsents === "object") {
    if (!applicationData.questionnaire.unitConsents) applicationData.questionnaire.unitConsents = {};
    Object.keys(serverConsents).forEach(fid => {
      if (serverConsents[fid] === true || String(serverConsents[fid]).toLowerCase() === "true") {
        applicationData.questionnaire.unitConsents[fid] = true;
      }
    });
  }

  // Full questionnaire records for consented families, read server-side (not stored in the draft).
  if (questionnaireStatus.records && typeof questionnaireStatus.records === "object") {
    window.__winnyServerQRecords = { ...(window.__winnyServerQRecords || {}), ...questionnaireStatus.records };
  }

  // After all individual traveller markings (from both crmFamilyGroups and submittedClients),
  // promote a family to "done" only when EVERY member's t.id is marked as submitted.
  // This is the single place that sets familyId, preventing premature family completion.
  {
    const submittedUnitsRef = applicationData.questionnaire.submittedUnits || {};
    const allTravellersRef = applicationData.deal.travellers || [];
    const familyIds = [...new Set(allTravellersRef.map(t => t.familyId).filter(Boolean))];
    familyIds.forEach(fid => {
      const members = allTravellersRef.filter(t => t.familyId === fid);
      if (members.length > 0 && members.every(t => t.id && submittedUnitsRef[t.id])) {
        submittedUnitsRef[fid] = true;
      }
    });
  }

  // If per-unit tracking exists, use it to decide if ALL units are done.
  // Without unit tracking on a multi-unit deal, assume partial — checkExternalQuestionnaireSubmission
  // will determine actual per-unit state. For single-unit deals the CRM flag alone is sufficient.
  const submittedUnits = applicationData.questionnaire.submittedUnits || {};
  const hasUnitTracking = Object.keys(submittedUnits).length > 0;
  const travellers = applicationData.deal.travellers || [];
  const _distinctFamilyIds = [...new Set(travellers.map(t => t.familyId || "family-1"))];
  const isMultiUnit = _distinctFamilyIds.length > 1;
  // submittedUnits is keyed by familyId when submitted via portal, or by
  // traveller id when hydrated from CRM submittedClients. Accept either scheme.
  const allDone = hasUnitTracking
    ? (_distinctFamilyIds.every(fid => submittedUnits[fid]) ||
       travellers.every(t => t.id && submittedUnits[t.id]))
    : !isMultiUnit;

  if (allDone) {
    applicationData.stepStatus.questionnaireCompleted = true;
    applicationData.questionnaire.creatorRecordId =
      String(questionnaireStatus.recordId || questionnaireStatus.recordID || "");
  } else {
    // Partial completion — explicitly reset in case the draft saved a stale true
    applicationData.stepStatus.questionnaireCompleted = false;
  }
}

// Backward compat: if any units were submitted but the full questionnaire isn't done yet
if (!applicationData.stepStatus.anyQuestionnaireSubmitted) {
  const submittedUnits = applicationData.questionnaire.submittedUnits || {};
  if (Object.keys(submittedUnits).length > 0) {
    applicationData.stepStatus.anyQuestionnaireSubmitted = true;
  }
}

syncCustomerToTraveller();
}
function parseApplicationsResponse(response) {
      const data = Array.isArray(response?.data) ? response.data[0] : response?.data || response || {};
      const raw = data.CRM_Response || data.crmResponse || data.Applications || data.applications || "";
      const parsed = typeof raw === "string" && raw.trim() ? safeJsonParse(raw) : raw;
      if (Array.isArray(parsed)) return parsed;
      if (Array.isArray(parsed?.deals)) return parsed.deals;
      if (Array.isArray(parsed?.applications)) return parsed.applications;
      if (Array.isArray(data.deals)) return data.deals;
      if (Array.isArray(data.applications)) return data.applications;
      return [];
    }

    // ── CRM lookups ──
    async function findContactByEmail(email) {
      if (!email) return null;
      if (hasCreatorRestTransport()) {
        const r = await crmRest("GET", `/${CONFIG.modules.contacts}/search?email=${encodeURIComponent(email)}`);
        return getResponseRows(r)[0] || null;
      }
      if (canUseCrmSdk() && window.ZOHO?.CRM?.API?.searchRecord) {
        const r = await ZOHO.CRM.API.searchRecord({ Entity: CONFIG.modules.contacts, Type: "email", Query: email });
        return getResponseRows(r)[0] || null;
      }
      if (canUseCrmSdk() && window.ZOHO?.CRM?.API?.getAllRecords) {
        const r = await crmGetRecords(CONFIG.modules.contacts, "id,First_Name,Last_Name,Email,Mobile,Phone");
        return getResponseRows(r).find((row) => String(row.Email||"").toLowerCase() === email.toLowerCase()) || null;
      }
      return null;
    }

    async function findDealById(dealId) {
      if (!dealId) return null;
      if (hasCreatorRestTransport()) {
        try {
          const r = await crmRest(
  "GET",
  `/${CONFIG.modules.deals}/${dealId}?fields=${encodeURIComponent(
    "id,Deal_Name,Stage,Amount,Contact_Name,Destination,Service_Type,Payment_Status,Application_Number,Payment_Amount,Payment_Requested,Amount_Received,Balance_Amount,Created_Time,Payer_Mode,Payer_Name,Payer_Email,Payer_Mobile,Payer_Relation,Invoice_in_Payer_Name,Service_Basket_JSON"
  )}`
);
          return getResponseRows(r)[0] || null;
        } catch(e) { console.warn(e); }
      }
      if (canUseCrmSdk() && window.ZOHO?.CRM?.API?.getRecord) {
        try {
          const r = await ZOHO.CRM.API.getRecord({ Entity: CONFIG.modules.deals, RecordID: dealId });
          return getResponseRows(r)[0] || r?.data?.[0] || r || null;
        } catch(e) { console.warn(e); }
      }
      return null;
    }

    async function refreshCurrentDealFromCrm(silent = false) {
      const dealId = String(applicationData.deal.crmDealId || "").trim();
      if (!dealId || state.refreshingCurrentDeal || !hasZohoTransport()) return false;

      state.refreshingCurrentDeal = true;
      try {
        const previousStatus = applicationData.payment.status;

let applicationDetails = null;

try {
  applicationDetails =
    await fetchApplicationDetailsViaPortalRequest(dealId);
} catch (detailsError) {
  console.warn(
    "[Winny] Complete CRM refresh was unavailable:",
    detailsError
  );
}

const deal =
  applicationDetails?.deal ||
  await findDealById(dealId);

// Ignore this response if the user opened or created another application
// while the CRM request was still running.
if (
  String(applicationData.deal.crmDealId || "").trim() !== dealId
) {
  console.log(
    "[Winny] Ignoring stale payment refresh for previous deal:",
    dealId
  );
  return false;
}

if (applicationDetails) {
  hydrateApplicationDetails(applicationDetails);
  // Detect external questionnaire submissions (traveller used pre-fill link directly).
  // Always run; checkExternalQuestionnaireSubmission skips internally only when every
  // per-traveller slot is confirmed.
  if (applicationData.deal.crmDealId) {
    checkExternalQuestionnaireSubmission(applicationData.deal.crmDealId)
      .then(changed => { if (changed) requestRender(); })
      .catch(err => console.warn("[Winny] External questionnaire check failed:", err));
  }
} else if (deal) {
  hydrateDealFromCrm(deal);
} else {
  const paymentStatus = await fetchPaymentStatusViaPortalRequest();

  // The active application may also change during the fallback request.
  if (
    String(applicationData.deal.crmDealId || "").trim() !== dealId
  ) {
    console.log(
      "[Winny] Ignoring stale fallback payment response for previous deal:",
      dealId
    );
    return false;
  }

  if (!paymentStatus) return false;
  applicationData.payment.status = paymentStatus;
          if (isFullyPaidStatus(applicationData.payment.status)) {
            applicationData.stepStatus.dealCompleted = true;
          } else if (!applicationData.stepStatus.questionnaireCompleted) {
            applicationData.stepStatus.dealCompleted = false;
          }
        }
        applicationData.crmSync.lastSyncAt = new Date().toISOString();
        saveDraft(false);

        // Push payer/billing details to CRM once per deal whenever payment is confirmed.
        // Keyed by dealId so it fires for each new application and retries on failure.
        const nowPaid = isFullyPaidStatus(applicationData.payment.status);
        if (nowPaid && applicationData.deal.crmDealId && state.billingPushedForDealId !== dealId) {
          state.billingPushedForDealId = dealId;
          try {
            const { saveDealData } = await import("./deal.js");
            await saveDealData({ syncOnly: true, silent: true });
          } catch (syncErr) {
            state.billingPushedForDealId = "";  // allow retry on next check
            console.warn("[Winny] Post-confirmation billing push failed:", syncErr);
          }
        }

        requestRender();
        requestRender();
        requestRender();

        if (!silent && previousStatus !== applicationData.payment.status) {
          toast(`Payment status updated: ${applicationData.payment.status}`);
        }
        console.log("[Winny] Refreshed CRM deal payment status:", {
          dealId,
          paymentStatus: applicationData.payment.status,
          dealCompleted: applicationData.stepStatus.dealCompleted
        });
        return true;
      } catch (error) {
        console.warn("[Winny] Current deal refresh failed:", error);
        if (!silent) toast("Could not refresh your payment status. Please try again.");
        return false;
      } finally {
        state.refreshingCurrentDeal = false;
      }
    }

    async function fetchPaymentStatusViaPortalRequest() {
      const creatorRecordId = await submitPortalCrmRequest("Check Payment Status");
      const result = await pollCreatorRecord(creatorRecordId, 10, 1500);

      if (result.Status === "Failed") {
        throw new Error(result.Error_Message || "Check Payment Status failed.");
      }

      let crmResponse = result.CRM_Response || "";
      if (typeof crmResponse === "string" && crmResponse.trim()) {
        try {
          crmResponse = JSON.parse(crmResponse);
        } catch (error) {
          console.warn("[Winny] Could not parse payment status CRM_Response:", crmResponse);
        }
      }

      return (
        result.Payment_Status ||
        crmResponse?.paymentStatus ||
        crmResponse?.Payment_Status ||
        crmResponse?.payment_status ||
        ""
      );
    }

    async function findLatestDealForContact(contactId) {
      if (!contactId) return null;
      if (hasCreatorRestTransport()) {
        const attempts = [
          () => crmRest("GET", `/${CONFIG.modules.contacts}/${contactId}/${CONFIG.modules.deals}?sort_by=Created_Time&sort_order=desc&per_page=10`),
          () => crmRest("GET", `/${CONFIG.modules.deals}/search?criteria=${encodeURIComponent(`(Contact_Name:equals:${contactId})`)}`)
        ];
        for (const attempt of attempts) {
          try { const r = await attempt(); const rows = getResponseRows(r); if (rows.length) return rows.sort(compareCreatedTimeDesc)[0]; } catch(e) { console.warn(e); }
        }
      }
      if (canUseCrmSdk() && window.ZOHO?.CRM?.API?.getRelatedRecords) {
        try { const r = await ZOHO.CRM.API.getRelatedRecords({ Entity: CONFIG.modules.contacts, RecordID: contactId, RelatedList: CONFIG.modules.deals, page: 1, per_page: 100 }); const rows = getResponseRows(r); if (rows.length) return rows.sort(compareCreatedTimeDesc)[0]; } catch(e) { console.warn(e); }
      }
      if (canUseCrmSdk() && window.ZOHO?.CRM?.API?.getAllRecords) {
        const r    = await crmGetRecords(CONFIG.modules.deals, "id,Deal_Name,Stage,Amount,Contact_Name,Destination,Service_Type,Payment_Status,Created_Time");
        const rows = getResponseRows(r).filter((row) => readZohoId(row.Contact_Name) === String(contactId));
        if (rows.length) return rows.sort(compareCreatedTimeDesc)[0];
      }
      return null;
    }

    async function findDealsForContact(contactId) {
      if (!contactId) return [];
      if (hasCreatorRestTransport()) {
        const attempts = [
          () => crmRest("GET", `/${CONFIG.modules.contacts}/${contactId}/${CONFIG.modules.deals}?sort_by=Created_Time&sort_order=desc&per_page=100`),
          () => crmRest("GET", `/${CONFIG.modules.deals}/search?criteria=${encodeURIComponent(`(Contact_Name:equals:${contactId})`)}`)
        ];
        for (const attempt of attempts) {
          try {
            const r = await attempt();
            const rows = getResponseRows(r);
            if (rows.length) return rows.sort(compareCreatedTimeDesc);
          } catch(e) { console.warn(e); }
        }
      }
      if (canUseCrmSdk() && window.ZOHO?.CRM?.API?.getRelatedRecords) {
        try {
          const r = await ZOHO.CRM.API.getRelatedRecords({ Entity: CONFIG.modules.contacts, RecordID: contactId, RelatedList: CONFIG.modules.deals, page: 1, per_page: 100 });
          const rows = getResponseRows(r);
          if (rows.length) return rows.sort(compareCreatedTimeDesc);
        } catch(e) { console.warn(e); }
      }
      if (canUseCrmSdk() && window.ZOHO?.CRM?.API?.getAllRecords) {
        const r = await crmGetRecords(CONFIG.modules.deals, "id,Deal_Name,Stage,Amount,Contact_Name,Destination,Service_Type,Payment_Status,Application_Number,Created_Time");
        const rows = getResponseRows(r).filter((row) => readZohoId(row.Contact_Name) === String(contactId));
        if (rows.length) return rows.sort(compareCreatedTimeDesc);
      }
      return [];
    }
    // Only application cards backed by a CRM Deal ID that still exists in
    // CRM get shown. Anything without a live, matching crmDealId is hidden —
    // no fallback matching by application number, since that field isn't
    // reliably saved to CRM.
    function pruneStaleLocalDrafts(validDeals) {
      const validIds = new Set((validDeals || []).map((d) => String(d.id || d.ID || "")).filter(Boolean));
      const indexKey = getDraftIndexKey();
      let drafts;
      try { drafts = JSON.parse(localStorage.getItem(indexKey) || "{}"); } catch (e) { return; }
      let changed = false;
      Object.keys(drafts).forEach((key) => {
        const draft = drafts[key];
       const draftDealId = String(
  draft?.deal?.crmDealId || ""
).trim();

// Application cards must be backed by a currently existing CRM Deal.
const stale =
  !draftDealId ||
  !validIds.has(draftDealId);
        if (stale) {
          delete drafts[key];
          changed = true;
        }
      });
      if (changed) {
        localStorage.setItem(indexKey, JSON.stringify(drafts));
        state.localApplicationDrafts = draftsToApplicationCards(drafts);
      }
      const currentDealId = String(applicationData.deal.crmDealId || "");
      if (currentDealId && !validIds.has(currentDealId)) {
        toast("This application is no longer available and has been removed.");
        try { localStorage.removeItem(CONFIG.localStorageKey); } catch (e) {}
        replaceApplicationData(blankApplication());
        state.dealSubStep = 1;
      }
    }
    function applicationCardFromDeal(deal) {
      const dealId = String(deal.id || deal.ID || "");
      const paymentStatus = readZohoValue(deal.Payment_Status) || "Pending";
      const stage = readZohoValue(deal.Stage) || "In Progress";
      const normalizedStage = String(stage).toLowerCase();
      const stageIndex = /submitted|closed/.test(normalizedStage)
        ? 5
        : /review/.test(normalizedStage)
          ? 4
          : /case file|cif|document submission|documents?/.test(normalizedStage)
            ? 3
            : /case question|questionnaire/.test(normalizedStage)
              ? 2
              : isFullyPaidStatus(paymentStatus) || /payment complete/.test(normalizedStage)
                ? 1
                : 0;
      const progressPercent = Math.round((stageIndex / 5) * 100);
      // Extract the customer/contact email from the deal when Deluge includes it.
      // Used as the ownership-check email for "Get Application Details" requests
      // so coordinators and users who changed email can still load full details.
      const contactObj = deal.Contact_Name && typeof deal.Contact_Name === "object" ? deal.Contact_Name : {};
      const customerEmail =
        readZohoValue(deal.Customer_Email) ||
        readZohoValue(deal.Contact_Email) ||
        String(contactObj.email || contactObj.Email || "").trim() ||
        "";
      return {
        source: "crm",
        dealId,
        applicationId: readApplicationNumber(deal),
        title: readZohoValue(deal.Deal_Name) || "Application",
        destination: readZohoValue(deal.Destination) || "",
        serviceType: readZohoValue(deal.Service_Type) || "",
        customerEmail,
        stage,
        stageIndex,
        progressPercent,
        paymentStatus,
        status: /closed|submitted|complete/i.test(stage) ? "Submitted" : "In Progress",
        createdTime: readZohoValue(deal.Created_Time) || ""
      };
    }

    async function findTravellersForDeal(dealId) {
      if (!dealId) return [];
      if (hasCreatorRestTransport()) {
        const attempts = [
          () => crmRest("GET", `/${CONFIG.modules.deals}/${dealId}/Traveller_Details?per_page=100&fields=id,Name,First_Name,Last_Name,Email,Mobile,Date_of_Birth,Passport_Number,Traveller_Type,Traveller_Relation,Family_Group,Agreement_Signed,Agreement_Signed_At`),
          () => crmRest("GET", `/${CONFIG.modules.travellers}/search?criteria=${encodeURIComponent(`(Deal_Name:equals:${dealId})`)}&fields=id,Name,First_Name,Last_Name,Email,Mobile,Date_of_Birth,Passport_Number,Traveller_Type,Traveller_Relation,Family_Group,Deal_Name,Agreement_Signed,Agreement_Signed_At`)
        ];
        for (const attempt of attempts) {
          try { const r = await attempt(); const rows = getResponseRows(r); if (rows.length) return rows; } catch(e) { console.warn(e); }
        }
      }
      if (canUseCrmSdk() && window.ZOHO?.CRM?.API?.getRelatedRecords) {
        try { const r = await ZOHO.CRM.API.getRelatedRecords({ Entity: CONFIG.modules.deals, RecordID: dealId, RelatedList: "Traveller_Details", page: 1, per_page: 100 }); const rows = getResponseRows(r); if (rows.length) return rows; } catch(e) { console.warn(e); }
      }
      if (canUseCrmSdk() && window.ZOHO?.CRM?.API?.getAllRecords) {
        const r = await crmGetRecords(CONFIG.modules.travellers, "id,Name,First_Name,Last_Name,Email,Mobile,Date_of_Birth,Passport_Number,Destination_Name,Service_Type,Traveller_Type,Traveller_Relation,Family_Group,Travelling_Countries,Deal_Name,Created_Time");
        return getResponseRows(r).filter((row) => readZohoId(row.Deal_Name) === String(dealId));
      }
      return [];
    }

    function reconcileTravellerCrmRows(rows) {
      if (!Array.isArray(rows) || !rows.length) return 0;
      const usedCrmIds = new Set(
        applicationData.deal.travellers
          .map((traveller) => String(traveller.crmId || ""))
          .filter(Boolean)
      );
      let matchedCount = 0;

      // Build a map of CRM rows by their id for fast lookup
      const crmRowById = new Map();
      rows.forEach((row) => {
        const id = String(row.id || row.ID || "");
        if (id) crmRowById.set(id, row);
      });

      applicationData.deal.travellers.forEach((traveller) => {
        // For travellers that already have a crmId, find their CRM row by id
        // and update type/relationship from live CRM data.
        let matchingRow = traveller.crmId ? crmRowById.get(String(traveller.crmId)) : null;

        if (!matchingRow) {
          // No crmId yet — match by email / name / family+type
          const localEmail = String(traveller.email || "").trim().toLowerCase();
          const localName = `${traveller.firstName || ""} ${traveller.lastName || ""}`.trim().toLowerCase();
          const localDob = String(traveller.dob || "").trim();
          const localFamilyGroup = String(traveller.familyId || traveller.Family_Group || "").trim();
          const rawLocalType = String(traveller.type || "").trim().toLowerCase();
          const localType = rawLocalType === "additional traveller" ? "co-traveller" : rawLocalType;

          matchingRow = rows.find((row) => {
            const crmId = String(row.id || row.ID || "");
            if (!crmId || usedCrmIds.has(crmId)) return false;
            const crmEmail = String(readZohoValue(row.Email) || "").trim().toLowerCase();
            const crmName = String(
              readZohoValue(row.Name) ||
              readZohoValue(row.Full_Name) ||
              `${readZohoValue(row.First_Name) || ""} ${readZohoValue(row.Last_Name) || ""}`
            ).trim().toLowerCase();
            const crmDob = String(readZohoValue(row.Date_of_Birth) || "").trim();

            if (localEmail && crmEmail && localEmail === crmEmail) return true;
            if (localName && crmName === localName && (!localDob || !crmDob || localDob === crmDob)) return true;
            const crmFamilyGroup = String(readZohoValue(row.Family_Group) || "").trim();
            const crmType = String(readZohoValue(row.Traveller_Type) || "").trim().toLowerCase();
            if (localFamilyGroup && crmFamilyGroup && localFamilyGroup === crmFamilyGroup &&
                localType && crmType && localType === crmType) return true;
            return false;
          });

          if (matchingRow) {
            traveller.crmId = String(matchingRow.id || matchingRow.ID);
            usedCrmIds.add(traveller.crmId);
            const crmFamilyGroup = readZohoValue(matchingRow.Family_Group);
            if (crmFamilyGroup && !traveller.familyId) traveller.familyId = crmFamilyGroup;
            const crmPassport = readZohoValue(matchingRow.Passport_Number);
            if (crmPassport) traveller.passportNumber = String(crmPassport);
          }
        }

        if (!matchingRow) return;

        // Sync type and relationship from CRM — savedPayload may have a stale generic
        // "Additional Traveller" type even if CRM has since been updated to "Spouse" etc.
        const crmRelation = String(readZohoValue(matchingRow.Traveller_Relation) || "").trim();
        const crmTravType = String(readZohoValue(matchingRow.Traveller_Type) || "").trim();
        if (crmTravType === "Primary Applicant") {
          traveller.type = "Primary Applicant";
          traveller.relationship = "Self";
        } else if (crmRelation === "Spouse") {
          traveller.type = "Spouse";
          traveller.relationship = "Spouse";
        } else if (["Child 1", "Child 2", "Child 3"].includes(crmRelation)) {
          traveller.type = "Child";
          traveller.relationship = crmRelation;
        } else if (crmRelation && crmRelation !== "Additional Traveller" && crmRelation !== "Co-Traveller") {
          traveller.relationship = crmRelation;
        }
        // A saved payload that never recorded who goes where: take it from the CRM traveller record.
        if (!Array.isArray(traveller.countries) || !traveller.countries.length) {
          const crmCountries = crmTravellerCountries(matchingRow);
          if (crmCountries.length) traveller.countries = crmCountries;
        }
        matchedCount += 1;
      });

      return matchedCount;
    }

    // ─── CRM HYDRATE ─────────────────────────────────────────────────────────

    function hydrateCustomerFromContact(contact) {
      applicationData.customer.firstName = readZohoValue(contact.First_Name) || applicationData.customer.firstName;
      applicationData.customer.lastName  = readZohoValue(contact.Last_Name)  || applicationData.customer.lastName;
      applicationData.customer.email     = readZohoValue(contact.Email)      || applicationData.customer.email;
      applicationData.customer.mobile    = readZohoValue(contact.Mobile) || readZohoValue(contact.Phone) || applicationData.customer.mobile;
    }

    function hydrateDealFromCrm(deal) {
      const dealId = deal.id || deal.ID || "";
      if (dealId) {
        applicationData.deal.crmDealId = String(dealId);
        applicationData.deal.dealSavedToCRM = true;
      }
      const appNo = readZohoValue(deal.Application_Number);
      if (appNo) applicationData.applicationId = appNo;
      applicationData.deal.dealName      = readZohoValue(deal.Deal_Name)      || applicationData.deal.dealName;
      applicationData.deal.destination   = readZohoValue(deal.Destination)    || applicationData.deal.destination;
      const crmAppType = readZohoValue(deal.Application_Type);
      if (crmAppType) {
        const appTypeMap = { "Individual": "individual", "Family/couple": "family", "Friends/Group": "friends", "Corporate": "corporate" };
        applicationData.deal.applicationType = appTypeMap[crmAppType] || applicationData.deal.applicationType;
      }
      // Corporate: pre-fill company name from the CRM Account (company) linked to this deal
      if (applicationData.deal.applicationType === "corporate") {
        const crmAccountName = readZohoValue(deal.Account_Name);
        if (crmAccountName && !applicationData.questionnaire.common.companyName) {
          applicationData.questionnaire.common.companyName = String(crmAccountName);
        }
      }
      const crmDateFrom = readZohoValue(deal.Travel_Date_From);
      const crmDateTo   = readZohoValue(deal.Travel_Date_To);
      if (crmDateFrom) applicationData.deal.travelDateFrom = String(crmDateFrom);
      if (crmDateTo)   applicationData.deal.travelDateTo   = String(crmDateTo);
      const crmServiceType = readZohoValue(deal.Service_Type);
      const crmGoal = getGoalDefinition(crmServiceType);
      if (crmGoal) {
        applicationData.deal.goal = crmGoal.label;
        applicationData.deal.serviceTypeKey = crmGoal.key;
      } else if (crmServiceType && !applicationData.deal.goal) {
        applicationData.deal.goal = crmServiceType;
      }
const crmReceivableRaw =
  readZohoValue(deal.Payment_Amount);

const crmAmountRaw =
  readZohoValue(deal.Amount);

const crmPaidRaw =
  readZohoValue(deal.Amount_Received);

const crmBalanceRaw =
  readZohoValue(deal.Balance_Amount);

const crmRequestedRaw =
  readZohoValue(deal.Payment_Requested);

const hasCrmNumber = (value) =>
  value !== null &&
  value !== undefined &&
  String(value).trim() !== "" &&
  Number.isFinite(Number(value));

if (hasCrmNumber(crmReceivableRaw) && Number(crmReceivableRaw) > 0) {
  applicationData.payment.grandTotal =
    Number(crmReceivableRaw);
} else if (hasCrmNumber(crmAmountRaw) && Number(crmAmountRaw) > 0) {
  applicationData.payment.grandTotal =
    Number(crmAmountRaw);
}

if (hasCrmNumber(crmPaidRaw)) {
  applicationData.payment.paidAmount =
    Number(crmPaidRaw);
}

if (hasCrmNumber(crmBalanceRaw)) {
  const crmBalance = Math.max(Number(crmBalanceRaw), 0);

  applicationData.payment.balanceAmount =
    crmBalance;

  applicationData.payment.crmBalanceAmount =
    crmBalance;
} else if (
  hasCrmNumber(crmReceivableRaw) &&
  hasCrmNumber(crmPaidRaw)
) {
  const calculatedBalance = Math.max(
    Number(crmReceivableRaw) - Number(crmPaidRaw),
    0
  );

  applicationData.payment.balanceAmount =
    calculatedBalance;

  applicationData.payment.crmBalanceAmount =
    calculatedBalance;
}

// Older CRM records can contain Amount/Amount Receivable = 0 while retaining
// the successful Amount Received. Preserve the saved payment snapshot when it
// exists; otherwise infer a non-negative total so a paid application never
// renders as ₹0 total with a negative balance.
if (
  Number(applicationData.payment.grandTotal || 0) <= 0 &&
  Number(applicationData.payment.paidAmount || 0) > 0
) {
  applicationData.payment.grandTotal =
    Number(applicationData.payment.paidAmount || 0) +
    Math.max(Number(applicationData.payment.crmBalanceAmount || 0), 0);
}

if (
  !(applicationData.deal.serviceBasket || []).length &&
  Number(applicationData.payment.baseCost || 0) <= 0 &&
  Number(applicationData.payment.grandTotal || 0) > 0
) {
  const addons = Math.max(Number(applicationData.payment.addons || 0), 0);
  const subtotal = Math.round(Number(applicationData.payment.grandTotal) / 1.18);
  applicationData.payment.baseCost = Math.max(subtotal - addons, 0);
  applicationData.payment.taxes = Math.max(
    Number(applicationData.payment.grandTotal) - subtotal,
    0
  );
}

if (hasCrmNumber(crmRequestedRaw)) {
  applicationData.payment.payableNow =
    Number(crmRequestedRaw);
}

// Payer / billing fields
const crmPayerMode = String(readZohoValue(deal.Payer_Mode) || "").trim();
if (crmPayerMode) {
  const incomingPayerMode = crmPayerMode.toLowerCase() === "primary" ? "primary" : "someone-else";
  // Don't let a stale CRM "Primary" overwrite a locally-filled "someone-else" entry.
  // CRM holds the last-pushed value; if the customer filled in payer details locally
  // but hasn't synced yet, the local draft is the source of truth.
  const localHasSomeoneElse =
    applicationData.deal.payerMode === "someone-else" &&
    applicationData.deal.externalPayer &&
    (applicationData.deal.externalPayer.name || applicationData.deal.externalPayer.email);
  if (!localHasSomeoneElse) {
    applicationData.deal.payerMode = incomingPayerMode;
  }
}
const crmPayerName     = readZohoValue(deal.Payer_Name);
const crmPayerEmail    = readZohoValue(deal.Payer_Email);
const crmPayerMobile   = readZohoValue(deal.Payer_Mobile);
const crmPayerRelation = readZohoValue(deal.Payer_Relation);
const crmInvoiceInPayerName = readZohoValue(deal.Invoice_in_Payer_Name);
// Only restore payer details from CRM when the deal was in someone-else mode
// AND the saved payer isn't the primary applicant themselves.
// Deluge sometimes writes the contact's own name/email into payer fields;
// restoring that would pre-fill the "someone else" form with the customer's own data.
const incomingPayerModeLower = crmPayerMode ? crmPayerMode.toLowerCase() : "";
if ((crmPayerName || crmPayerEmail || crmPayerMobile || crmPayerRelation) && incomingPayerModeLower === "someone-else") {
  const _primaryT = (applicationData.deal.travellers || []).find(t => t.type === "Primary Applicant") || {};
  const _primaryName  = `${_primaryT.firstName || ""} ${_primaryT.lastName || ""}`.trim().toLowerCase();
  const _primaryEmail = (_primaryT.email || applicationData.customer?.email || "").toLowerCase().trim();
  const _payerName    = String(crmPayerName  || "").toLowerCase().trim();
  const _payerEmail   = String(crmPayerEmail || "").toLowerCase().trim();
  const _isSelf = (_primaryName  && _payerName  && _payerName  === _primaryName)
               || (_primaryEmail && _payerEmail && _payerEmail === _primaryEmail);
  if (!_isSelf) {
    if (!applicationData.deal.externalPayer) applicationData.deal.externalPayer = {};
    if (crmPayerName)     applicationData.deal.externalPayer.name     = String(crmPayerName);
    if (crmPayerEmail)    applicationData.deal.externalPayer.email    = String(crmPayerEmail);
    if (crmPayerMobile)   applicationData.deal.externalPayer.mobile   = String(crmPayerMobile);
    if (crmPayerRelation) applicationData.deal.externalPayer.relation = String(crmPayerRelation);
    if (crmInvoiceInPayerName !== null && crmInvoiceInPayerName !== undefined && crmInvoiceInPayerName !== "") {
      applicationData.deal.externalPayer.invoiceInPayerName =
        crmInvoiceInPayerName === true || String(crmInvoiceInPayerName).toLowerCase() === "true";
    }
  } else {
    // Payer fields contain the primary applicant's own data — reset to blank
    // so the "someone else" form opens empty for a real third-party payer.
    applicationData.deal.externalPayer = { name: "", email: "", mobile: "", relation: "" };
    applicationData.deal.payerMode = "primary";
  }
}

const crmServiceBasketRaw = readZohoValue(deal.Service_Basket_JSON);
if (crmServiceBasketRaw && !(applicationData.deal.serviceBasket || []).length) {
  try {
    const basket = JSON.parse(crmServiceBasketRaw);
    if (Array.isArray(basket) && basket.length) {
      applicationData.deal.serviceBasket = basket;
      applicationData.deal.selectedServices = [
        ...new Set(basket.map((item) => item.pkgId).filter(Boolean))
      ];
    }
  } catch (e) {
    console.warn("[Winny] Could not parse Service_Basket_JSON from CRM:", e);
  }
}

const crmStatusRaw =
  readZohoValue(deal.Payment_Status);

const crmStatus =
  String(crmStatusRaw || "").trim();

const crmStage =
  String(readZohoValue(deal.Stage) || "").trim();

applicationData.payment.status =
  crmStatus ||
  (crmStage === "Payment Received" ? "Paid" : "Pending");

if (/partial/i.test(applicationData.payment.status)) {
  applicationData.payment.paymentMode = "Partial";
}

applicationData.stepStatus.dealCompleted =
  isFullyPaidStatus(applicationData.payment.status);

// Advance the portal step to match the CRM stage so an application that was
// progressed in the original Zoho widget (or on another device) opens at the
// right step when no local draft has set currentStep yet.
if (!applicationData.currentStep || applicationData.currentStep <= 1) {
  if (/submitted|closed/i.test(crmStage)) {
    applicationData.currentStep = 6;
    applicationData.stepStatus.questionnaireCompleted = true;
    applicationData.stepStatus.cifCompleted = true;
  } else if (/review/i.test(crmStage)) {
    applicationData.currentStep = 5;
    applicationData.stepStatus.questionnaireCompleted = true;
    applicationData.stepStatus.cifCompleted = true;
  } else if (/cif|document submission|documents?/i.test(crmStage)) {
    applicationData.currentStep = 4;
    applicationData.stepStatus.questionnaireCompleted = true;
  } else if (/case question|questionnaire/i.test(crmStage) || isFullyPaidStatus(applicationData.payment.status)) {
    applicationData.currentStep = 2;
  }
}
    }

    // The countries a traveller is going to, as stored on their CRM traveller record. Without this a
    // reloaded application has no per-traveller countries and every traveller is shown every destination.
    function crmTravellerCountries(row) {
      const raw = row && row.Travelling_Countries;
      const list = Array.isArray(raw) ? raw : (raw ? String(raw).split(",") : []);
      return [...new Set(list
        .map((v) => (v && typeof v === "object") ? (v.display_value || v.name || v.value || "") : v)
        .map((v) => String(v || "").trim())
        .filter(Boolean))];
    }

    function hydrateTravellersFromCrm(rows) {
      // Preserve agreement state already loaded from localStorage (draft) so that
      // a CRM field that hasn't propagated yet doesn't overwrite a known-signed state.
      const localSigned = new Map();
      (applicationData.deal.travellers || []).forEach((t) => {
        if (t.crmId && t.agreementSigned) {
          localSigned.set(String(t.crmId), {
            agreementSigned: t.agreementSigned,
            agreementSignedAt: t.agreementSignedAt || "",
          });
        }
      });

      applicationData.deal.travellers = rows.map((row, index) => {
        const crmId = String(row.id || row.ID || "");
        const local = localSigned.get(crmId) || {};
        const name  = readZohoValue(row.Name) || readZohoValue(row.Full_Name) || "";
        const parts = name.split(" ");
        const crmSigned = readZohoValue(row.Agreement_Signed) === true
                       || String(readZohoValue(row.Agreement_Signed) || "").toLowerCase() === "true";
        return {
          id:           `crm-traveller-${crmId || index}`,
          crmId,
          familyId:     readZohoValue(row.Family_Group) || "family-1",
          type:
  readZohoValue(row.Traveller_Type) === "Primary Applicant"
    ? "Primary Applicant"
    : readZohoValue(row.Traveller_Relation) === "Spouse"
      ? "Spouse"
      : ["Child 1", "Child 2", "Child 3"].includes(
          readZohoValue(row.Traveller_Relation)
        )
        ? "Child"
        : (index === 0 ? "Primary Applicant" : "Additional Traveller"),
          firstName:    readZohoValue(row.First_Name) || parts.shift() || "",
          lastName:     readZohoValue(row.Last_Name)  || parts.join(" "),
          dob:          readZohoValue(row.Date_of_Birth) || "",
          relationship: readZohoValue(row.Traveller_Relation) || "",
          nationality:  readZohoValue(row.Nationality)  || "Indian",
          email:           readZohoValue(row.Email)  || "",
          mobile:          readZohoValue(row.Mobile) || "",
          passportNumber:  readZohoValue(row.Passport_Number) || "",
          countries:       crmTravellerCountries(row),
          serviceType:     readZohoValue(row.Service_Type) || applicationData.deal.goal || "",
          agreementSigned: local.agreementSigned || crmSigned,
          agreementSignedAt: local.agreementSignedAt || readZohoValue(row.Agreement_Signed_At) || "",
        };
      });
    }

    // ── Questionnaire Snapshot ────────────────────────────────────────────────
    // Saves (or updates) the raw questionnaire state JSON for one family group
    // to Visitor_Visa_Questionnaire_Sales1 via the Deluge bridge, keyed by
    // CRM Deal ID + Family Group.  Returns the Creator record ID or null.
    async function saveQuestionnaireSnapshot(familyGroupId = "family-1") {
      if (!applicationData.deal.crmDealId) return null;

      const fg = String(familyGroupId || "family-1").slice(0, 30);
      const travellersInGroup = applicationData.deal.travellers.filter(
        (t) => (t.familyId || "family-1") === familyGroupId
      );
      const primaryTraveller =
        travellersInGroup.find((t) => t.type === "Primary Applicant") ||
        travellersInGroup[0] ||
        null;

      const snapshotPayload = JSON.stringify({
        familyGroup:        fg,
        primaryTravellerId: primaryTraveller?.id || "",
        questionnaire:      applicationData.questionnaire
      });

      const recordData = {
        Request_Type: "Questionnaire Snapshot",
        Status:       "Pending",
        Customer_Email: applicationData.customer.email || applicationData.crmSync.loggedInEmail || "",
        CRM_Deal_ID:  String(applicationData.deal.crmDealId).trim(),
        Payload:      snapshotPayload
      };

      try {
        let recordId = null;
        if (window.ZOHO?.CREATOR?.DATA?.addRecords) {
          const res = await ZOHO.CREATOR.DATA.addRecords({
            app_name:  CONFIG.creator.appLinkName,
            form_name: CONFIG.creator.formLinkNames.portalCrmRequest,
            payload:   { data: recordData }
          });
          if (res?.code === 3000) recordId = res?.data?.ID || res?.data?.id || null;
        } else if (window.ZOHO?.CREATOR?.API?.addRecord) {
          const res = await ZOHO.CREATOR.API.addRecord({
            appName:  CONFIG.creator.appLinkName,
            formName: CONFIG.creator.formLinkNames.portalCrmRequest,
            data:     { data: recordData }
          });
          if (res?.code === 3000) recordId = res?.data?.ID || res?.data?.id || null;
        }

        if (!recordId) return null;

        const result = await pollCreatorRecord(recordId, 8, 2000);
        if (result?.Status === "Success" || result?._timedOut) {
          console.log("[Winny] Questionnaire snapshot saved. Creator record:", result?.CRM_Response || recordId);
          return result?.CRM_Response || recordId;
        }
        console.warn("[Winny] Questionnaire snapshot failed:", result?.Error_Message);
        return null;
      } catch (e) {
        console.warn("[Winny] saveQuestionnaireSnapshot error:", e.message || e);
        return null;
      }
    }

export {
  submitPortalCrmRequest, pollCreatorRecord, saveQuestionnaireSnapshot,
  loadPortalCustomerData, loadApplicationCardsFromDeals,
  fetchApplicationsViaPortalRequest, fetchApplicationDetailsViaPortalRequest,
  hydrateApplicationDetails, parseApplicationsResponse,
  readApplicationNumber, extractApplicationNumberFromDetails, enrichMissingApplicationNumbers,
  findContactByEmail, findDealById, refreshCurrentDealFromCrm,
  fetchPaymentStatusViaPortalRequest, findLatestDealForContact, findDealsForContact,
  pruneStaleLocalDrafts, applicationCardFromDeal, findTravellersForDeal, reconcileTravellerCrmRows,
  hydrateCustomerFromContact, hydrateDealFromCrm, hydrateTravellersFromCrm
};
