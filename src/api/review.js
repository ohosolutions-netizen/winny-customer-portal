// ─────────────────────────────────────────────────────────────────────────
// Review + Success — copied VERBATIM from the original widget. Both are
// innerHTML islands (renderReview → qs("#stepReview"), renderSuccess →
// qs("#stepSuccess")). reviewCard / getSectionProgress / declarationsComplete
// are the verbatim helpers they use.
//
// NOTE ON submitApplication: in the original source, submitApplication() is
// CALLED (handleClick "submit-application" and nextStep on step 5) but is NEVER
// DEFINED — a latent bug in the original (clicking Submit would throw a
// ReferenceError). To avoid changing behaviour by inventing a submit flow, it is
// preserved here as a no-op. Wire a real CRM submit here if/when the original
// intent is confirmed.
// ─────────────────────────────────────────────────────────────────────────
import { CONFIG } from "../config/config.js";
import { applicationData } from "../store/runtime.js";
import { qs } from "../lib/dom.js";
import { getByPath, escapeHtml, formatCurrency, formatDateTime, safeJsonParse } from "../lib/utils.js";
import { getPortalUserFamilyId } from "../core/questionnaire.js";
import { getCustomerName, getSelectedServiceNames, isVisitTravel, isDocumentChecklistClear, isFullyPaidStatus } from "../core/derive.js";
import { getGoalDefinition } from "../core/catalog.js";
import { cifDestinationInstances, cifInstanceData, cifIsInstanceSaved, cifNormalizeCountry, cifTypeForCountry, cifInstanceSlug } from "../core/cif.js";
import { toast, showLoader, hideLoader, requestRender } from "../lib/ui.js";
import { saveDraft } from "../core/drafts.js";
import { submitPortalCrmRequest, pollCreatorRecord } from "./portal.js";
import { crmUpdateRecord } from "./zoho.js";

export async function submitApplication() {
  showLoader("Submitting your application...");
  try {
    const existingAppIds = applicationData.crmSync?.applicationIds || [];

    // For non-visit-travel (CIF step was skipped) Application records haven't
    // been created yet — call "Create Applications" now to create them in CRM
    // linked to the Deal and each Traveller, exactly as the CIF step would.
    if (existingAppIds.length === 0) {
      const createReqId = await submitPortalCrmRequest("Create Applications");
      if (!createReqId) throw new Error("CRM did not return a request record ID.");

      const createResult = await pollCreatorRecord(createReqId, 15, 1500);
      if (createResult.Status !== "Success") throw new Error(createResult.Error_Message || "Application creation failed.");

      const crmResponse = safeJsonParse(createResult.CRM_Response || "{}") || {};
      const applicationIds = Array.isArray(crmResponse.applicationIds) ? crmResponse.applicationIds : [];
      if (!applicationIds.length) throw new Error("CRM did not return any Application record IDs.");

      applicationData.crmSync.applicationIds = applicationIds;

      // Stamp the correct Service_Type and portal Application_Reference_No on each
      // newly created Application record (Deluge defaults to "Visitor Visa" and
      // uses an auto-number; this corrects both fields immediately after creation).
      const serviceTypeKey = applicationData.deal.serviceTypeKey || applicationData.deal.goal || "";
      const crmServiceType = getGoalDefinition(serviceTypeKey)?.crmLabel || applicationData.deal.goal || "";
      const portalAppNumber = applicationData.applicationId || "";
      if (crmServiceType || portalAppNumber) {
        const patch = {};
        if (crmServiceType) patch.Service_Type = crmServiceType;
        if (portalAppNumber) patch.Application_Reference_No = portalAppNumber;
        await Promise.allSettled(
          applicationIds.map(id => crmUpdateRecord(CONFIG.modules.applications, id, patch))
        );
      }
    }

    // Mark submitted and advance to the Success step.
    applicationData.stepStatus.submitted = true;
    applicationData.review.submittedAt = new Date().toISOString();
    applicationData.currentStep = 6;
    saveDraft(false);

    // Persist stage to CRM so the dashboard reflects "Submitted" even if
    // localStorage is cleared in a later session.
    const submitDealId = String(applicationData.deal.crmDealId || "").trim();
    if (submitDealId) {
      crmUpdateRecord(CONFIG.modules.deals, submitDealId, { Stage: "Submitted" }).catch(() => {});
    }

    hideLoader();
    toast("Application submitted successfully!");
    requestRender();
    window.scrollTo(0, 0);
  } catch (error) {
    hideLoader();
    console.error("[Winny] submitApplication failed:", error);
    toast(`Submission failed: ${error.message || error}. Please try again.`);
  }
}

    // ── reviewCard (source 14355-14363) ──
    function reviewCard(title, rows, editStep) {
      return `<article class="review-card">
        <div style="display:flex;justify-content:space-between;gap:12px;align-items:center;margin-bottom:6px">
          <h3>${escapeHtml(title)}</h3>
          <button class="btn" type="button" data-action="edit-step" data-step="${editStep}">Edit</button>
        </div>
        ${rows.map(([key, value]) => `<div class="review-row"><span>${escapeHtml(key)}</span><strong>${escapeHtml(String(value || "Pending"))}</strong></div>`).join("")}
      </article>`;
    }

    // ── getSectionProgress (source 14365-14369) ──
    function getSectionProgress(fields) {
      const total  = fields.length || 1;
      const filled = fields.filter(([, path, type]) => type === "checkbox" ? Boolean(getByPath(applicationData, path)) : String(getByPath(applicationData, path) ?? "").trim()).length;
      return Math.round((filled / total) * 100);
    }

    // Every (traveller, destination form) pair this application needs: each traveller only owes the forms for
    // the countries they are travelling to, whichever family they belong to.
    function reviewCifPairs() {
      const travellers = applicationData.deal.travellers || [];
      const dealCountries = String(applicationData.deal.destination || "").split(",").map(c => c.trim()).filter(Boolean);
      const pairs = [];
      travellers.forEach(traveller => {
        const own = Array.isArray(traveller.countries) && traveller.countries.length ? traveller.countries : dealCountries;
        const seen = new Set();
        own.map(c => cifNormalizeCountry(c)).forEach(country => {
          const key = String(country || "").toLowerCase();
          if (!country || seen.has(key)) return;
          seen.add(key);
          pairs.push({ travId: traveller.id, instanceId: `${cifInstanceSlug(country)}-${cifTypeForCountry(country)}` });
        });
      });
      return pairs;
    }

    // ── declarationsComplete (source 14394-14400) ──
    function declarationsComplete() {
      const pairs = reviewCifPairs();
      return Boolean(pairs.length && pairs.every(p => cifIsInstanceSaved(p.travId, p.instanceId)));
    }

    // Questionnaire summary from the answers the questionnaire actually stores (per family and per traveller),
    // not the old single-form fields.
    function reviewQuestionnaireSummary() {
      const q = applicationData.questionnaire || {};
      const purposeMap = {
        "family":"To meet Family Member / Relative", "family-func":"To attend family function",
        "tourism":"Tourism (customized itinerary)", "tourism-group":"Tourism (Group itinerary)",
        "business":"Business visit", "friend":"To meet Friend", "convocation":"To attend convocation",
        "transit":"Transit", "medical":"Medical Treatment", "other":"Other"
      };
      const fundsMap = { "4-7l":"4–7 Lakh INR", "7-10l":"7–10 Lakh INR", "10-15l":"10–15 Lakh INR", "15-20l":"15–20 Lakh INR", "20l-plus":"20 Lakh+ INR" };
      const uniq = arr => [...new Set(arr.filter(Boolean))];
      const sets = [q].concat(Object.values(q.unitShared || {}));
      const travellers = applicationData.deal.travellers || [];
      const purposes = uniq(sets.flatMap(x => Array.isArray(x && x.purpose) ? x.purpose.map(k => purposeMap[k] || "") : []));
      const countries = uniq(sets.flatMap(x => String((x && x.applyingCountries) || "").split(",").map(c => c.trim())));
      const funds = uniq(travellers.map(t => fundsMap[((q.finance || {})[t.id] || {}).fundsRange] || ""));
      const refusals = travellers.map(t => ((q.history || {})[t.id] || {}).refusal).filter(Boolean);
      return {
        purpose: purposes.join(", ") || (typeof q.purpose === "string" ? q.purpose : ""),
        countries: countries.join(", ") || q.countriesText || applicationData.deal.destination || "",
        funds: funds.join(" / ") || q.fundsReady || "",
        refusal: refusals.length ? (refusals.includes("yes") ? "Yes" : "No") : (q.immigrationRefusal || "")
      };
    }

    // ── Per-traveller review ──
    const getTravellerDisplayName = (t) => `${t?.firstName || ""} ${t?.lastName || ""}`.trim() || t?.name || t?.Name || "Traveller";
    let reviewActiveTraveller = "";
    function setReviewTraveller(id) { reviewActiveTraveller = String(id || ""); renderReview(); }

    // Answers are shown for the signed-in person's own family, or for another family only when they agreed to share.
    function reviewCanSeeAnswers(traveller) {
      const own = getPortalUserFamilyId();
      return traveller.familyId === own || Boolean((applicationData.questionnaire.unitConsents || {})[traveller.familyId]);
    }

    function reviewTravellerCifPairs(traveller) {
      return reviewCifPairs().filter(p => p.travId === traveller.id);
    }

    function reviewTravellerStatus(traveller) {
      const q = applicationData.questionnaire || {};
      const qDone = Boolean((q.submittedUnits || {})[traveller.familyId]);
      const pairs = reviewTravellerCifPairs(traveller);
      const cifDone = pairs.length > 0 && pairs.every(p => cifIsInstanceSaved(p.travId, p.instanceId));
      return { qDone, cifDone, done: qDone && cifDone, pairs };
    }

    function reviewTravellerSection() {
      const travellers = applicationData.deal.travellers || [];
      if (!travellers.length) return "";
      const active = travellers.find(t => t.id === reviewActiveTraveller) || travellers[0];
      const statuses = new Map(travellers.map(t => [t.id, reviewTravellerStatus(t)]));
      const doneCount = travellers.filter(t => statuses.get(t.id).done).length;
      const tabs = travellers.map(t => {
        const st = statuses.get(t.id);
        const on = t.id === active.id;
        const dot = `<span style="display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:7px;background:${st.done ? "#16a34a" : "#f59e0b"}"></span>`;
        return `<button type="button" data-action="review-traveller" data-id="${escapeHtml(t.id)}" style="cursor:pointer;border-radius:10px;padding:9px 16px;font-size:13px;font-weight:700;border:1px solid ${on ? "transparent" : "#d9e1f0"};background:${on ? "linear-gradient(135deg,#1d4ed8,#0ea5e9)" : "#fff"};color:${on ? "#fff" : "#26324d"}">${dot}${escapeHtml(getTravellerDisplayName(t))}</button>`;
      }).join("");

      const q = applicationData.questionnaire || {};
      const st = statuses.get(active.id);
      const canSee = reviewCanSeeAnswers(active);
      const sets = (q.unitShared || {});
      const snap = sets[active.familyId + "::" + active.id] || sets[active.familyId] || (active.familyId === getPortalUserFamilyId() ? q : {});
      const purposeMap = {
        "family":"To meet Family Member / Relative", "family-func":"To attend family function",
        "tourism":"Tourism (customized itinerary)", "tourism-group":"Tourism (Group itinerary)",
        "business":"Business visit", "friend":"To meet Friend", "convocation":"To attend convocation",
        "transit":"Transit", "medical":"Medical Treatment", "other":"Other"
      };
      const fundsMap = { "4-7l":"4–7 Lakh INR", "7-10l":"7–10 Lakh INR", "10-15l":"10–15 Lakh INR", "15-20l":"15–20 Lakh INR", "20l-plus":"20 Lakh+ INR" };
      const purpose = (Array.isArray(snap.purpose) ? snap.purpose.map(k => purposeMap[k] || "").filter(Boolean).join(", ") : "");
      const countries = active.countries && active.countries.length ? active.countries.join(", ") : String(snap.applyingCountries || applicationData.deal.destination || "");
      const refusalRaw = ((q.history || {})[active.id] || {}).refusal;
      const fundsRaw = ((q.finance || {})[active.id] || {}).fundsRange;
      const hidden = "Private (not shared)";

      const travellerCard = reviewCard("Traveller", [
        ["Name", getTravellerDisplayName(active)],
        ["Type", active.type || ""],
        ["Relationship", active.relationship || ""],
        ["Email", active.email || ""],
        ["Travelling to", countries]
      ], 2);
      const questionnaireCard = reviewCard("Questionnaire", canSee ? [
        ["Status", st.qDone ? "Submitted" : "Pending"],
        ["Purpose", purpose],
        ["Funds", fundsMap[fundsRaw] || ""],
        ["Refusal", refusalRaw === "yes" ? "Yes" : refusalRaw === "no" ? "No" : ""]
      ] : [
        ["Status", st.qDone ? "Submitted" : "Pending"],
        ["Answers", hidden]
      ], 2);

      const cifRows = st.pairs.map(p => {
        const inst = (cifDestinationInstances().find(i => i.id === p.instanceId));
        const label = inst ? inst.country : p.instanceId.replace(/-[a-z]+$/, "");
        return [label + " CIF", cifIsInstanceSaved(p.travId, p.instanceId) ? "Saved" : "Pending"];
      });
      if (canSee) {
        const ukPair = st.pairs.find(p => /-uk$/.test(p.instanceId));
        const p1 = ukPair ? ((cifInstanceData(active.id, ukPair.instanceId).f1) || {}) : {};
        if (ukPair) {
          cifRows.push(["Passport", p1.Passport_number_or_travel_document_reference_number || "—"]);
          cifRows.push(["Employment", p1.What_is_your_employment_status || "—"]);
          cifRows.push(["City", (p1.Your_current_residence_address || {}).district_city || "—"]);
        }
      } else {
        cifRows.push(["Answers", hidden]);
      }
      cifRows.push(["Declarations", st.cifDone ? "Complete" : "Pending"]);
      const cifCard = reviewCard("CIF forms", cifRows, 4);

      return `<div style="margin:4px 0 12px;font-size:13px;color:#5b6784">Travellers — ${doneCount} of ${travellers.length} fully complete</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px">${tabs}</div>
        <div class="review-grid">${travellerCard}${questionnaireCard}${cifCard}</div>`;
    }

    // ── renderReview (source 7821-7849) ──
     function renderReview() {
      const docsPending = isVisitTravel() && !isDocumentChecklistClear();
      qs("#stepReview").innerHTML = `
        ${docsPending ? `<div style="display:flex;align-items:flex-start;gap:10px;background:#fff8e1;border:1.5px solid #f59e0b;border-radius:10px;padding:14px 18px;margin-bottom:18px;font-size:14px;color:#7c5100;">
          <span style="font-size:20px;line-height:1">&#x2139;&#xFE0F;</span>
          <div><strong>CIF submitted &#x2713;</strong> — Your CIF forms have been saved and submitted successfully.<br>
          Please complete the <strong>Document Checklist</strong> (Step 3) before submitting your application. The Submit button will remain locked until all required documents are uploaded.</div>
        </div>` : ""}
        <div class="review-grid">
          ${reviewCard("Customer Information", [["Name",getCustomerName()],["Email",applicationData.customer.email],["Mobile",applicationData.customer.mobile],["Nationality",applicationData.customer.nationality]], 1)}
          ${reviewCard("Deal Information",     [["Deal",applicationData.deal.dealName||"Pending CRM creation"],["Destination",applicationData.deal.destination],["Services",getSelectedServiceNames()],["Travellers",applicationData.deal.travellers.length]], 1)}
          ${reviewCard("Payment Information",  [["Status",applicationData.payment.status],["Method",applicationData.payment.method || (isFullyPaidStatus(applicationData.payment.status) ? "—" : "")],["Total",formatCurrency(applicationData.payment.grandTotal)],["Paid At",applicationData.payment.paidAt?formatDateTime(applicationData.payment.paidAt):(isFullyPaidStatus(applicationData.payment.status) ? "—" : "")]], 1)}
          ${isVisitTravel() ? `<div style="grid-column:1/-1">${reviewTravellerSection()}</div>` : ""}
        </div>
`;
    }

    // ── renderSuccess (source 7851-7864) ──
    function renderSuccess() {
      qs("#stepSuccess").innerHTML = `
        <section class="success-screen">
          <div class="success-icon">✓</div>
          <h2>Application Submitted</h2>
          <p>Your case has been submitted to the Winny Global case team. A case officer will review the file and contact the customer within 24 hours.</p>
          <div class="review-card" style="max-width:520px;margin:0 auto;text-align:left">
            <div class="review-row"><span>Application Number</span><strong>${escapeHtml(applicationData.applicationId || "Pending")}</strong></div>
            <div class="review-row"><span>Submitted</span><strong>${applicationData.stepStatus.submitted ? formatDateTime(applicationData.review.submittedAt) : "Pending"}</strong></div>
            <div class="review-row"><span>Next Step</span><strong>Case officer review</strong></div>
            <div class="review-row"><span>Contact</span><strong>support@winnyglobal.com</strong></div>
          </div>
        </section>`;
    }

export { renderReview, renderSuccess, reviewCard, getSectionProgress, declarationsComplete, setReviewTraveller };
