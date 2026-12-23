// ─────────────────────────────────────────────────────────────────────────
// Questionnaire submit + save — per-traveller record model.
// saveQuestionnaire(familyId) creates ONE Creator record per traveller in
// the given unit (Primary Applicant, Spouse, Children, Others).
// submitQuestionnaire(familyId) is per-unit and only marks the step complete
// once every unit has been submitted.
// ─────────────────────────────────────────────────────────────────────────
import { CONFIG } from "../config/config.js";
import { applicationData, state } from "../store/runtime.js";
import { toast, showLoader, hideLoader, fail } from "../lib/ui.js";
import { saveDraft } from "../core/drafts.js";
import { showStep } from "../core/navigation.js";
import { scheduleDocumentChecklistRefresh } from "./documents.js";
import {
  validateQuestionnaireForCreator, isQuestionnaireChild, rerenderQuestionnaire,
  showQuestionnaireValidationSection, deriveQuestionnaireUnits, qState,
} from "../core/questionnaire.js";

// ── Choice-value maps (verified against live Visitor_Visa_Questionnaire_Sales1) ──
const purposeMap = {
  "family": "To meet Family Member / Relative", "family-func": "To attend family function",
  "tourism": "Tourism (customized itinerary)", "tourism-group": "Tourism (Group itinerary)",
  "business": "Business visit (Conference/Seminar/Meeting/Exhibition/Trade Fair/Site Visits/Receiving Training)",
  "friend": "To meet Friend", "convocation": "To attend convocation",
  "transit": "Transit", "medical": "Medical Treatment", "other": "Other (Please Specify)"
};
const functionTypeMap = { wedding:"Wedding", engagement:"Engagement", reception:"Reception", anniversary:"Anniversary", birthday:"Birthday", housewarming:"Housewarming" };
const maritalStatusMap = { single:"Single(Never Married)", married:"Married", divorced:"Divorced", widowed:"Widowed", separated:"Separated" };
const inviterRelationMap = { direct:"Directly related to me", spouse:"Related to my spouse" };
const inviterMap = {
  father:"Father", mother:"Mother", brother:"Brother", sister:"Sister",
  son:"Son", daughter:"Daughter", uncle:"Uncle", aunt:"Aunt", cousin:"Cousin",
  grandson:"Grandson", granddaughter:"Granddaughter", husband:"Husband", wife:"Wife", grandparents:"Grandparents"
};
const inviterStatusMap = { citizen:"Citizen", pr:"Permanent Resident", work:"Work Visa Holder", student:"Student Visa Holder", dependent:"Dependent Visa Holder" };
const inviterOccupMap = { employed:"Employed (Job)", business:"Business owner / Self-Employed" };
const sponsorOccupMap = { employed:"Employed (Job)", business:"Business Owner", freelancer:"Self employed (Freelancer)", retired:"Retired with pension", homemaker:"Homemaker", student:"Student", unemployed:"Unemployed", other:"Other (Please Specify)" };
const sponsorBizTypeMap = { sole:"Sole Proprietorship (Sole owner)", partnership:"Partnership", pvtltd:"Public, Private, or an LLP" };
const sponsorInvestMap = {
  "sinv-savings":"Savings account",
  "sinv-fd":"Fixed Deposit (FD) / Recurring Deposit (RD)",
  "sinv-mf":"Mutual Funds / Shares / Demat",
  "sinv-other":"Other liquid savings"
};
const sponsorMap = {
  parent:"Parent (Father / Mother)", spouse:"Spouse (Husband / Wife)", sibling:"Sibling (Brother / Sister)",
  extended:"Extended Relative (Uncle,Aunt,Cousin)", employer:"Current Employee", event:"Event Organizers"
};
const fundsRangeMap = { "4-7l":"4 -7 Lakh INR", "7-10l":"7-10 Lakh INR", "10-15l":"10-15 Lakh INR", "15-20l":"15-20 Lakh INR", "20l-plus":"20 Lakh+ INR" };
const occMapPrimary = {
  "occ-employed":"Employed (Job)", "occ-freelancer":"Self-Employed (Freelancer)", "occ-business":"Business Owner",
  "occ-homemaker":"Homemaker", "occ-pensioner":"Retired with Pension", "occ-retired-nopension":"Retired without Pension",
  "occ-student":"Student", "occ-unemployed":"Unemployed", "occ-other":"Other — Please Specify"
};
const occMapSpouse = {
  "occ-employed":"Employed (Job)", "occ-freelancer":"Self-Employed (Freelancer)", "occ-business":"Business Owner",
  "occ-pensioner":"Retired with Pension", "occ-student":"Student", "occ-homemaker":"Homemaker",
  "occ-retired-nopension":"Retired without Pension", "occ-other":"Other — Please Specify"
};
// Unified biz type map (covers both bizType and spouseBizType keys)
const bizTypeMap = {
  sole:"Sole Proprietorship (Sole owner)", partnership:"Partnership",
  pvtltd:"Public, Private, or an LLP", pvtllp:"Public, Private, or an LLP"
};
const assetMap = {
  "asset-house":"House", "asset-shop":"Shop", "asset-office":"Office", "asset-building":"Building",
  "asset-flat":"Apartment", "asset-factory":"Factory", "asset-shed":"Shed", "asset-warehouse":"Warehouse",
  "asset-plot":"Plot", "asset-land":"Land", "asset-none":"None", "asset-other":"Other (Please Specify)"
};
const investMap = {
  "inv-stocks":"Stock Market", "inv-bank":"Bank Savings", "inv-fd":"FD (Fix deposits)", "inv-mf":"Mutual Funds",
  "inv-ppf":"PPF (Public Provident Fund)", "inv-epf":"EPF (Employee's Provident Fund)", "inv-bonds":"Bonds",
  "inv-gold":"Gold", "inv-postal":"Postal Certificate/Savings", "inv-none":"I do not have any investments",
  "inv-other":"Other (Please Specify)"
};
const tiesMap = {
  "housing":"Position in Housing society (Chairman/Secretory)",
  "social":"Holding position in social community (Samaj, Group etc.)",
  "bizassoc":"Holding position in business or trade association",
  "coop":"Holding position in Credit or Co-operative society",
  "vol":"Voluntary position in Hospital, Educational Institute, NGO",
  "religious":"Holding position in religious group, trust or temple",
  "service":"Holding position in service club like Lions Club, Jaycees, Rotary Club etc.",
  "member":"Active membership in any of the above",
  "none":"I don't have any position or membership in any of the above"
};
const doingOccMap = { preschool:"Student", school:"Student", college:"Student", infant:"" };
const doingLabelMap = { preschool:"Preschool / Nursery", school:"School Student", college:"College Student", infant:"Not Enrolled (Infant)" };

const mapMulti = (multiAnswers, map) =>
  Object.entries(map)
    .filter(([key]) => Boolean((multiAnswers || {})[key]))
    .map(([, value]) => String(value).trim());

const yesNo = (value) => value === "yes" ? "Yes" : value === "no" ? "No" : "";

const toZohoDate = (isoDate) => {
  if (!isoDate) return "";
  const d = new Date(isoDate + "T00:00:00");
  if (isNaN(d.getTime())) return "";
  const day = String(d.getDate()).padStart(2, "0");
  const month = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][d.getMonth()];
  return `${day}-${month}-${d.getFullYear()}`;
};

// ── submitSingleRecord ─────────────────────────────────────────────────────
// Tries SDK v2 then SDK v1. Returns the Creator record ID string on success.
async function submitSingleRecord(recordData) {
  const formName = CONFIG.creator.formLinkNames.questionnaire;
  let lastError = null;

  if (window.ZOHO?.CREATOR?.DATA?.addRecords) {
    try {
      const res = await ZOHO.CREATOR.DATA.addRecords({
        app_name: CONFIG.creator.appLinkName,
        form_name: formName,
        payload: { data: recordData }
      });
      console.log("[Winny] SDK v2 questionnaire response:", JSON.stringify(res));
      if (Number(res?.code) === 3000 && res?.data?.ID) return res.data.ID;
      throw new Error(`Creator rejected record (${res?.code}): ${res?.message || JSON.stringify(res)}`);
    } catch (err) {
      lastError = err;
      console.error("[Winny] SDK v2 questionnaire save failed:", err);
    }
  }

  if (window.ZOHO?.CREATOR?.API?.addRecord) {
    try {
      const res = await ZOHO.CREATOR.API.addRecord({
        accountOwnerName: CONFIG.creator.appOwner,
        appLinkName: CONFIG.creator.appLinkName,
        formLinkName: formName,
        data: { data: recordData }
      });
      console.log("[Winny] SDK v1 questionnaire response:", JSON.stringify(res));
      if (Number(res?.code) === 3000 && res?.data?.ID) return res.data.ID;
      throw new Error(`Creator rejected record (${res?.code}): ${res?.message || JSON.stringify(res)}`);
    } catch (err) {
      lastError = err;
      console.error("[Winny] SDK v1 questionnaire save failed:", err);
    }
  }

  if (!window.ZOHO?.CREATOR?.DATA?.addRecords && !window.ZOHO?.CREATOR?.API?.addRecord) {
    throw new Error("Zoho Creator connection is unavailable. The questionnaire was saved only as a local draft and was not submitted.");
  }

  if (lastError instanceof Error) throw lastError;
  throw new Error(
    lastError?.message || lastError?.error || (lastError ? JSON.stringify(lastError) : null) ||
    "Zoho Creator did not create the questionnaire record."
  );
}

// ── saveQuestionnaire ──────────────────────────────────────────────────────
// Builds and submits one Creator record per traveller in the given unit.
// Pass travellerIndex to save only that traveller; omit for all.
// Returns an array of { travellerId, creatorRecordId }.
async function saveQuestionnaire(familyId, travellerIndex) {
  if (!applicationData.deal.crmDealId) {
    throw new Error("CRM Deal ID is missing. Questionnaire cannot be linked to the correct Deal.");
  }
  saveDraft(false);

  const units = deriveQuestionnaireUnits();
  const unit = units.find(u => u.familyId === familyId) || units[0];
  if (!unit) throw new Error("No questionnaire unit found for familyId: " + familyId);

  const q    = applicationData.questionnaire;
  const fin  = q.finance || {};
  const hist = q.history || {};
  const ties = q.ties    || {};
  const isCorporate = String(applicationData.deal.applicationType || "").toLowerCase() === "corporate";
  const companyName = (q.common || {}).companyName || "";
  const gstNumber   = (q.common || {}).gstNumber   || "";

  const selectedPurposeKeys = Array.isArray(q.purpose) ? q.purpose : [];
  const hasFamilyPurpose    = selectedPurposeKeys.includes("family");
  const hasInviterPurpose   = selectedPurposeKeys.some(p => ["family","friend","family-func","convocation","business"].includes(p));

  const applyingCountries    = (q.applyingCountries || "").split(",").map(s => s.trim()).filter(Boolean);
  const questionnaireHasCanada = applyingCountries.some(c => c.toLowerCase() === "canada");
  const allTravelDateEntries = Object.values(q.travelDates || {}).filter(d => d && d.entry);
  const firstEntry           = allTravelDateEntries[0]?.entry || "";
  const lastExit             = allTravelDateEntries[allTravelDateEntries.length - 1]?.exit || "";
  const firstEntryZoho       = toZohoDate(firstEntry);
  const lastExitZoho         = toZohoDate(lastExit);
  const hasPreplanned        = q.arrangements === "yes";

  const inviterValues = hasFamilyPurpose
    ? (Array.isArray(q.inviter) ? q.inviter : []).map(k => inviterMap[k]).filter(Boolean)
    : [];

  // Q_Token: use the primary applicant's token for all records in this unit
  const unitPrimary = unit.travellers.find(t => t.type === "Primary Applicant") || unit.travellers[0] || {};
  const qToken = unitPrimary.qToken || (applicationData.deal.travellers || []).find(t => t.qToken)?.qToken || "";

  // Companion slots — list other unit members for context on primary record
  const allUnitTravellers = unit.travellers;
  const unitCompanions = allUnitTravellers.filter(t => t.id !== unitPrimary.id);
  const travellerSlots = [];
  const sp = allUnitTravellers.find(t => t.type === "Spouse");
  if (sp) travellerSlots.push({ trav: sp, relation: "Spouse" });
  allUnitTravellers.filter(isQuestionnaireChild).forEach((c, i) =>
    travellerSlots.push({ trav: c, relation: `Child ${i+1}` })
  );
  unitCompanions.filter(t => !travellerSlots.some(s => s.trav.id === t.id)).forEach(t => {
    if (travellerSlots.length < 4) travellerSlots.push({ trav: t, relation: "" });
  });
  const slotName     = i => travellerSlots[i] ? `${travellerSlots[i].trav.firstName||""} ${travellerSlots[i].trav.lastName||""}`.trim() : "";
  const slotRelation = i => travellerSlots[i] ? travellerSlots[i].relation : "";
  const companionCount = allUnitTravellers.filter(t => t.id !== unitPrimary.id).length;
  const totalCountVal  = companionCount === 0 ? "None" : String(Math.min(companionCount, 4));

  // ── Common fields shared across every per-traveller record ──────────────
  const primaryTravellerName = `${unitPrimary.firstName || ""} ${unitPrimary.lastName || ""}`.trim()
    || `${applicationData.customer.firstName || ""} ${applicationData.customer.lastName || ""}`.trim();
  const commonFields = {
    Client_Name: primaryTravellerName,
    CRM_ID:  applicationData.deal.crmDealId || "",
    Q_Token: qToken,
    Family_Group: familyId,
    Primary_Traveller_ID: unitPrimary.crmId || "",
    Data_Sharing_Consent: !!((q.unitConsents || {})[familyId]),

    Applying_for_Country1: applyingCountries,
    Applying_for_Country:  applyingCountries[0] || "",
    What_is_the_purpose_of_your_visit: selectedPurposeKeys.map(p => purposeMap[p] || p),
    Please_describe_your_exact_purpose_of_visit: selectedPurposeKeys.includes("other") ? (q.purposeOther || "") : "",
    Do_you_have_specific_travel_plans_or_a_pre_planned_itinerary: hasPreplanned ? "Yes" : "No",
    Marital_Status: maritalStatusMap[q.maritalStatus] || "",
    Approx_Travel_Start_Date: firstEntryZoho,
    Approx_Travel_End_Date:   lastExitZoho,
    When_do_you_intend_to_travel:      !hasPreplanned ? firstEntryZoho : "",
    What_is_your_intended_travel_date:  hasPreplanned ? firstEntryZoho : "",
    Total_number_of_people_traveling_with_you: totalCountVal,

    ...(inviterValues.length ? { Who_is_inviting_you: inviterValues } : {}),
    Please_indicate_the_type_of_function_you_will_attend:
      selectedPurposeKeys.includes("family-func") ? (functionTypeMap[q.functionType] || "") : "",
    What_is_the_inviter_s_immigration_status:
      hasInviterPurpose ? (inviterStatusMap[q.inviterStatus] || "") : "",
    What_is_your_inviter_s_current_occupation:
      hasInviterPurpose ? (inviterOccupMap[q.inviterOccup] || "") : "",
    Do_you_have_or_will_you_have_invitation_letter_for_your_visit:
      hasInviterPurpose ? (q.invitationLetter === "yes" ? "Yes" : "No") : "",
    Is_the_inviter_related_to_you_directly_or_through_your_spouse:
      hasFamilyPurpose ? (inviterRelationMap[q.inviterRelation] || "") : "",

    // Corporate fields (empty string for non-corporate — Creator ignores blank values)
    ...(isCorporate && companyName ? { Company_Name: companyName } : {}),
    ...(isCorporate && gstNumber   ? {
      GST_Registration_Number: gstNumber,
      Description: `GST / Registration Number: ${gstNumber}`,
    } : {}),
  };

  // ── Build one record per traveller in this unit ─────────────────────────
  const results = [];
  const travellersToSave = travellerIndex !== undefined
    ? [unit.travellers[travellerIndex]].filter(Boolean)
    : unit.travellers;

  for (const traveller of travellersToSave) {
    const tId      = traveller.id;
    const tFin     = fin[tId]  || {};
    const tHist    = hist[tId] || {};
    const tTiesM   = (ties[tId] || {}).multiAnswers || {};
    const tFinM    = tFin.multiAnswers || {};
    const isChild  = isQuestionnaireChild(traveller);
    const isPrimary = traveller.type === "Primary Applicant";
    const isSpouse  = traveller.type === "Spouse";

    const knownTypes = new Set(["Primary Applicant", "Spouse", "Child", "Friend", "Colleague", "Parent", "Other"]);
    const travellerType =
      isPrimary ? "Primary Applicant" :
      isSpouse  ? "Spouse" :
      isChild   ? "Child" :
      (knownTypes.has(traveller.type) ? traveller.type : "Other");

    const travellerName = `${traveller.firstName || ""} ${traveller.lastName || ""}`.trim();

    let perTravellerFields = {};

    if (isChild) {
      // Children: occupation from doing, skip finance/assets/investments/ties
      const childInfo = (q.childrenInfo || {})[tId] || {};
      const doing = childInfo.doing || "";
      perTravellerFields = {
        What_is_your_current_occupation: doingOccMap[doing] ? [doingOccMap[doing]] : [],
        Please_provide_more_information_about_selection: doingLabelMap[doing] || "",
        Own_Travel_History: yesNo(tHist.prevTravel),
        Do_you_currently_hold_valid_USA_Visa: questionnaireHasCanada ? yesNo(tHist.usaVisa) : "",
        Do_you_have_any_previous_visa_refusals: yesNo(tHist.refusal),
        Own_Entry_Refusal: yesNo(tHist.border),
        Provide_details_in_Refused_data: [
          tHist.refusal === "yes" && tHist.refusalDetail ? `Visa refusal: ${tHist.refusalDetail}` : "",
          tHist.border  === "yes" && tHist.borderDetail  ? `Border/immigration: ${tHist.borderDetail}` : "",
        ].filter(Boolean).join(" | "),
        Own_Criminal_Record: yesNo(tHist.criminalRecord),
        Provide_details_in_Criminal_Record: tHist.criminalRecord === "yes" ? (tHist.criminalDetail || "") : "",
      };

    } else if (isPrimary) {
      const fundingSelections = Array.isArray(tFin.funding) ? tFin.funding : (tFin.funding ? [tFin.funding] : []);
      const hasSponsor        = fundingSelections.includes("sponsor");
      const isBusinessOwner   = Boolean(tFinM["occ-business"]);
      const hasOtherOcc       = Boolean(tFinM["occ-other"]);
      const needsItr          = ["occ-employed","occ-freelancer","occ-pensioner","occ-business"].some(k => Boolean(tFinM[k]));
      const hasOtherAsset     = Boolean(tFinM["asset-other"]);
      const hasOtherInvest    = Boolean(tFinM["inv-other"]);

      perTravellerFields = {
        // Funding
        How_will_you_be_funding_your_trip: fundingSelections.map(v =>
          ({ sponsor:"Some one else will pay for me (sponsor or 3rd party)", inviter:"My Inviter", self:"Self-funded" })[v]
        ).filter(Boolean),
        Who_is_the_Financial_Sponsor: hasSponsor ? (sponsorMap[tFin.sponsorType] || "") : "",
        What_is_your_financial_sponsor_s_current_occupation: hasSponsor
          ? ["employed","business","retired","homemaker","other"].filter(k => tFinM["socc-" + k] || (!["employed","business","retired","homemaker","other"].some(x => tFinM["socc-" + x]) && tFin.sponsorOccup === k)).map(k => sponsorOccupMap[k]).filter(Boolean)
          : [],
        What_type_of_business_do_your_financial_sponsor_own: (hasSponsor && (tFinM["socc-business"] || tFin.sponsorOccup === "business")) ? (sponsorBizTypeMap[tFin.sponsorBizType] || "") : "",
        What_liquid_investments_does_the_financial_sponsor_hold_select_all_that_apply: hasSponsor ? mapMulti(tFinM, sponsorInvestMap) : [],
        How_much_liquid_funds_available_to_you_to_support_your_trip: fundsRangeMap[tFin.fundsRange] || "",

        // Occupation
        What_is_your_current_occupation: mapMulti(tFinM, occMapPrimary),
        Please_provide_more_information_about_selection: hasOtherOcc ? (tFin.moreInfo || "") : "",
        Do_your_ITRs_from_the_last_two_years_reflect_your_current_occupation: needsItr
          ? (tFin.itr === "yes" ? "Yes" : tFin.itr === "notsure" ? "Not sure" : tFin.itr === "nofile" ? "I do not file ITR" : tFin.itr === "no" ? "No" : "")
          : "",
        What_type_of_business_do_you_own: isBusinessOwner ? (bizTypeMap[tFin.bizType] || "") : "",

        // Assets + investments
        Please_select_the_types_of_immovable_property_you_own_in_India: mapMulti(tFinM, assetMap),
        Please_provide_which_type_of_other_assets_do_you_own: hasOtherAsset ? (tFin.otherAssetDesc || "") : "",
        Please_select_what_kind_of_liquid_investment_you_hold: mapMulti(tFinM, investMap),
        Please_provide_which_type_of_other_investments_do_you_have: hasOtherInvest ? (tFin.otherInvestment || "") : "",

        // Ties
        Business_Data: mapMulti(tTiesM, tiesMap),

        // History
        Own_Travel_History: yesNo(tHist.prevTravel),
        Do_you_currently_hold_valid_USA_Visa: questionnaireHasCanada ? yesNo(tHist.usaVisa) : "",
        Do_you_have_any_previous_visa_refusals: yesNo(tHist.refusal),
        Own_Entry_Refusal: yesNo(tHist.border),
        Provide_details_in_Refused_data: [
          tHist.refusal === "yes" && tHist.refusalDetail ? `Visa refusal: ${tHist.refusalDetail}` : "",
          tHist.border  === "yes" && tHist.borderDetail  ? `Border/immigration: ${tHist.borderDetail}` : "",
        ].filter(Boolean).join(" | "),
        Own_Criminal_Record: yesNo(tHist.criminalRecord),
        Provide_details_in_Criminal_Record: tHist.criminalRecord === "yes" ? (tHist.criminalDetail || "") : "",

        // Companion context (primary record only)
        Traveller_1: slotName(0), Traveller_1_Relation: slotRelation(0),
        Traveller_2: slotName(1), Traveller_2_Relation: slotRelation(1),
        Traveller_3: slotName(2), Traveller_3_Relation: slotRelation(2),
        Traveller_4: slotName(3), Traveller_4_Relation: slotRelation(3),
      };

    } else if (isSpouse) {
      const isBusinessOwner = Boolean(tFinM["occ-business"]);
      const hasOtherOcc     = Boolean(tFinM["occ-other"]);
      const needsItr        = ["occ-employed","occ-freelancer","occ-pensioner","occ-business","occ-other"].some(k => Boolean(tFinM[k]));

      perTravellerFields = {
        // Spouse-specific occupation fields (for Deluge/reporting backward compat)
        Please_select_employment_source_of_income_of_your_spouse: mapMulti(tFinM, occMapSpouse),
        Please_select_your_spouse_s_ownership_type_in_business: isBusinessOwner ? (bizTypeMap[tFin.spouseBizType] || bizTypeMap[tFin.bizType] || "") : "",
        Do_your_spouse_s_ITRs_from_the_last_two_years_reflect_their_occupation: needsItr
          ? (tFin.itr === "yes" ? "Yes" : tFin.itr === "notsure" ? "Not sure" : tFin.itr === "nofile" ? "I do not file ITR" : tFin.itr === "no" ? "No" : "")
          : "",
        Please_describe_your_spouse_s_other_source_of_income_employment_which_is_not_listed_above: hasOtherOcc ? (tFin.otherIncomeDesc || "") : "",

        // Also populate primary occupation field for uniform per-traveller reporting
        What_is_your_current_occupation: mapMulti(tFinM, occMapSpouse),

        // Spouse history
        Has_your_spouse_ever_visited_any_country_other_than_their_country_of_nationality: yesNo(tHist.prevTravel),
        Does_your_spouse_hold_a_currently_valid_USA_Visa: questionnaireHasCanada ? yesNo(tHist.usaVisa) : "",
        Has_your_spouse_received_previous_visa_refusals: yesNo(tHist.refusal),
        "For_any_country_has_your_spouse_ever_been_refused_entry_at_the_border_deported_stayed_beyond_valid": yesNo(tHist.border),
        "Has_your_spouse_ever_had_any_criminal_convictions_driving_offences_outstanding_criminal_proceeding": yesNo(tHist.criminalRecord),
        Provide_details_in_Refused_data: [
          tHist.refusal === "yes" && tHist.refusalDetail ? `Visa refusal: ${tHist.refusalDetail}` : "",
          tHist.border  === "yes" && tHist.borderDetail  ? `Border/immigration: ${tHist.borderDetail}` : "",
        ].filter(Boolean).join(" | "),
        Provide_details_in_Criminal_Record: tHist.criminalRecord === "yes" ? (tHist.criminalDetail || "") : "",

        // Also set primary history fields so each record is self-contained
        Own_Travel_History: yesNo(tHist.prevTravel),
        Do_you_currently_hold_valid_USA_Visa: questionnaireHasCanada ? yesNo(tHist.usaVisa) : "",
      };

    } else {
      // Other companion types: minimal — just common trip data + whatever history they have
      perTravellerFields = {
        Own_Travel_History: yesNo(tHist.prevTravel),
        Do_you_currently_hold_valid_USA_Visa: questionnaireHasCanada ? yesNo(tHist.usaVisa) : "",
        Do_you_have_any_previous_visa_refusals: yesNo(tHist.refusal),
        Own_Entry_Refusal: yesNo(tHist.border),
        Provide_details_in_Refused_data: [
          tHist.refusal === "yes" && tHist.refusalDetail ? `Visa refusal: ${tHist.refusalDetail}` : "",
          tHist.border  === "yes" && tHist.borderDetail  ? `Border/immigration: ${tHist.borderDetail}` : "",
        ].filter(Boolean).join(" | "),
        Own_Criminal_Record: yesNo(tHist.criminalRecord),
        Provide_details_in_Criminal_Record: tHist.criminalRecord === "yes" ? (tHist.criminalDetail || "") : "",
      };
    }

    // Each traveller's record carries only the countries they are going to (and those countries' dates).
    const ownCountries = applyingCountries.filter(c => (traveller.countries || []).includes(c));
    const tCountries = ownCountries.length ? ownCountries : applyingCountries;
    const tDates = tCountries.map(c => (q.travelDates || {})[c]).filter(d => d && d.entry);
    const tEntryZoho = toZohoDate(tDates[0]?.entry || "");
    const tExitZoho  = toZohoDate(tDates[tDates.length - 1]?.exit || "");
    const tripOverrides = {
      Applying_for_Country1: tCountries,
      Applying_for_Country:  tCountries[0] || "",
      Approx_Travel_Start_Date: tEntryZoho,
      Approx_Travel_End_Date:   tExitZoho,
      When_do_you_intend_to_travel:      !hasPreplanned ? tEntryZoho : "",
      What_is_your_intended_travel_date:  hasPreplanned ? tEntryZoho : "",
    };

    const recordData = {
      ...commonFields,
      ...tripOverrides,
      Traveller_Type: travellerType,
      // Override Client_Name with this traveller's own name so the Deluge
      // document-requirement automation can link each record to the correct
      // CRM Traveller. commonFields sets the unit primary's name for all, which
      // causes every companion's Creator record to show up under the primary's
      // CRM traveller, skipping companion document checklists entirely.
      Client_Name: travellerName || commonFields.Client_Name,
      ...perTravellerFields,
    };

    console.log(`[Winny] Saving questionnaire record for ${travellerType} (${travellerName})`, JSON.stringify(recordData));

    const creatorRecordId = await submitSingleRecord(recordData);
    results.push({ travellerId: tId, creatorRecordId });
  }

  return results;
}

// ── submitQuestionnaire ────────────────────────────────────────────────────
// Per-traveller submit. travellerIndex scopes the save to one traveller.
// Marks unit complete once all travellers in the unit have been submitted.
async function submitQuestionnaire(familyId = "family-1", travellerIndex) {
  if (applicationData.stepStatus.questionnaireCompleted) {
    toast("This questionnaire has already been submitted and is locked.");
    rerenderQuestionnaire();
    return false;
  }

  if (state.submittingQuestionnaire) {
    toast("Questionnaire submission is already in progress.");
    return false;
  }

  // Check if this specific traveller (by index) has already been submitted
  const submittedTravellers = ((applicationData.questionnaire.submittedTravellers || {})[familyId]) || {};
  const units = deriveQuestionnaireUnits();
  const unit = units.find(u => u.familyId === familyId) || units[0];
  if (travellerIndex !== undefined && submittedTravellers[travellerIndex]) {
    toast("This traveller's questionnaire has already been submitted.");
    rerenderQuestionnaire();
    return false;
  }

  // If no travellerIndex, fall back to whole-unit submit (legacy path)
  const submittedUnits = applicationData.questionnaire.submittedUnits || {};
  if (travellerIndex === undefined && submittedUnits[familyId]) {
    toast("This family's questionnaire has already been submitted.");
    rerenderQuestionnaire();
    return false;
  }

  state.submittingQuestionnaire = true;

  const validationError = validateQuestionnaireForCreator(travellerIndex);
  if (validationError) {
    state.submittingQuestionnaire = false;
    showQuestionnaireValidationSection();
    return fail(validationError);
  }

  if (!applicationData.deal.crmDealId) {
    state.submittingQuestionnaire = false;
    return fail("Application not found. Please open the correct application or save your details before submitting the questionnaire.");
  }

  // For corporate/friends apps, portal-fill = implicit consent (agent acts on behalf)
  {
    const appType = (applicationData.deal.applicationType || "").toLowerCase();
    if (appType === "corporate" || appType === "friends") {
      const _units = deriveQuestionnaireUnits();
      const _unit = _units.find(u => u.familyId === familyId);
      const _fillMode = (_unit?.travellers[0] || {}).qFillMode || "owner";
      if (_fillMode !== "link") {
        if (!applicationData.questionnaire.unitConsents) applicationData.questionnaire.unitConsents = {};
        applicationData.questionnaire.unitConsents[familyId] = true;
      }
    }
  }

  showLoader("Saving questionnaire…");

  let travellerResults = [];
  try {
    travellerResults = await saveQuestionnaire(familyId, travellerIndex);

    // Track per-traveller submissions by index (index is always defined; .id may be undefined)
    if (!applicationData.questionnaire.submittedTravellers) applicationData.questionnaire.submittedTravellers = {};
    if (!applicationData.questionnaire.submittedTravellers[familyId]) applicationData.questionnaire.submittedTravellers[familyId] = {};
    if (travellerIndex !== undefined) {
      applicationData.questionnaire.submittedTravellers[familyId][travellerIndex] = true;
    } else {
      // Legacy whole-unit path: mark all indices
      (unit?.travellers || []).forEach((_, i) => {
        applicationData.questionnaire.submittedTravellers[familyId][i] = true;
      });
    }

    // Store record IDs
    if (!applicationData.questionnaire.creatorRecordIds) {
      applicationData.questionnaire.creatorRecordIds = {};
    }
    // Always replace (not append) so retries don't accumulate duplicate IDs
    applicationData.questionnaire.creatorRecordIds[familyId] = travellerResults.map(r => r.creatorRecordId);

    // Backward-compat: set creatorRecordId to the primary applicant's record
    const primaryResult = travellerResults.find(r =>
      (applicationData.deal.travellers || []).find(t => t.id === r.travellerId && t.type === "Primary Applicant")
    ) || travellerResults[0];
    if (primaryResult) {
      applicationData.questionnaire.creatorRecordId = primaryResult.creatorRecordId;
    }

    // Check if all travellers in this unit have now been submitted (by index)
    const allUnits = deriveQuestionnaireUnits();
    const thisUnit = allUnits.find(u => u.familyId === familyId) || allUnits[0];
    const unitTravCount = (thisUnit?.travellers || []).length;
    const submittedForUnit = applicationData.questionnaire.submittedTravellers[familyId] || {};
    const unitAllDone = unitTravCount > 0 &&
      Array.from({ length: unitTravCount }, (_, i) => i).every(i => submittedForUnit[i]);

    if (unitAllDone) {
      // All travellers in this unit submitted — mark unit as complete
      if (!applicationData.questionnaire.submittedUnits) applicationData.questionnaire.submittedUnits = {};
      applicationData.questionnaire.submittedUnits[familyId] = true;
      if (!applicationData.questionnaire.submittedUnitsAt) applicationData.questionnaire.submittedUnitsAt = {};
      applicationData.questionnaire.submittedUnitsAt[familyId] = new Date().toISOString();
      qState.unitCompletions[familyId] = true;
    }

    // Mark that at least one unit has been submitted (unlocks Documents step)
    applicationData.stepStatus.anyQuestionnaireSubmitted = true;

    // Check if all units are now done
    const allUnitsDone = allUnits.every(u => applicationData.questionnaire.submittedUnits?.[u.familyId]);

    if (allUnitsDone) {
      applicationData.questionnaire.countriesText = applicationData.questionnaire.applyingCountries || applicationData.deal.destination || "";
      applicationData.stepStatus.questionnaireCompleted = true;
      state.documents.items = [];
      state.documents.loaded = false;
      state.documents.loadedForDealId = null;
      saveDraft(false);
      toast("Questionnaire submitted ✓ CIF unlocked.");
      showStep(3);
      scheduleDocumentChecklistRefresh();
    } else {
      saveDraft(false);
      const travellerName = travellerIndex !== undefined ? (() => {
        const t = (thisUnit?.travellers || [])[travellerIndex];
        return t ? `${t.firstName || ""} ${t.lastName || ""}`.trim() : "";
      })() : "";
      toast(`${travellerName ? travellerName + "'s" : "Questionnaire"} profile submitted ✓`);
      // Reset document list so it reloads fresh when user navigates to Documents
      state.documents.items = [];
      state.documents.loaded = false;
      state.documents.loadedForDealId = null;
      // Return to unit overview so the next traveller can start
      qState.viewMode = "auto";
      qState.activeTravellerIndex = 0;
      qState.currentSection = 0;
      qState.completedSections = [];
      rerenderQuestionnaire();
    }

    return true;
  } catch (error) {
    console.error("[Winny] Questionnaire submit failed:", error);
    // Roll back optimistic per-traveller state
    if (travellerIndex !== undefined) {
      const stMap = (applicationData.questionnaire.submittedTravellers || {})[familyId];
      if (stMap) delete stMap[travellerIndex];
    }
    // Roll back unit completion if we set it
    if (applicationData.questionnaire.submittedUnits) {
      delete applicationData.questionnaire.submittedUnits[familyId];
    }
    if (qState.unitCompletions) {
      delete qState.unitCompletions[familyId];
    }
    toast(`Questionnaire save failed: ${error.message || error}`);
    return false;
  } finally {
    state.submittingQuestionnaire = false;
    hideLoader();
  }
}

// ── checkExternalQuestionnaireSubmission ──────────────────────────────────
// Queries Creator directly for questionnaire records submitted via the
// external pre-fill link (bypassing the portal's submitQuestionnaire flow).
// Returns true if it changed applicationData (caller should requestRender).

function hasCreatorQueryApi() {
  return Boolean(
    window.ZOHO?.CREATOR?.DATA?.getRecords ||
    window.ZOHO?.CREATOR?.API?.invokeUrl ||
    window.ZOHO?.CREATOR?.API?.getRecords
  );
}

async function waitForCreatorApi(maxMs = 8000) {
  if (hasCreatorQueryApi()) return true;
  // Also attempt SDK init if ZOHO.CREATOR exists but wasn't init'd yet
  if (window.ZOHO?.CREATOR?.init) {
    try { await window.ZOHO.CREATOR.init(); } catch (_) {}
    if (hasCreatorQueryApi()) return true;
  }
  const step = 500;
  let waited = 0;
  while (waited < maxMs) {
    await new Promise(r => setTimeout(r, step));
    waited += step;
    if (window.ZOHO?.CREATOR?.init && !hasCreatorQueryApi()) {
      try { await window.ZOHO.CREATOR.init(); } catch (_) {}
    }
    if (hasCreatorQueryApi()) {
      console.log(`[Winny] Creator SDK became available after ${waited}ms`);
      return true;
    }
  }
  console.warn(`[Winny] Creator SDK still unavailable after ${maxMs}ms — skipping external questionnaire check`);
  return false;
}

// "Save and Submit later" records are not submissions.
const isDraftRecord = (r) => String(r?.Draft ?? "").toLowerCase() === "true";

// The report listing only returns its visible columns, which leaves out
// Data_Sharing_Consent. Fetch the full record so the consent flag is known.
async function enrichWithConsent(rows, reportName) {
  const isTrue = (v) => v === true || v === 1 || ["true", "1", "yes"].includes(String(v ?? "").toLowerCase());
  return Promise.all((rows || []).map(async (r) => {
    const id = String(r?.ID || r?.id || "").trim();
    if (!r || !id || isTrue(r.Data_Sharing_Consent)) return r;
    let full = null;
    try {
      if (window.ZOHO?.CREATOR?.DATA?.getRecordById) {
        const res = await ZOHO.CREATOR.DATA.getRecordById({ app_name: CONFIG.creator.appLinkName, report_name: reportName, id, field_config: "all" });
        if (Number(res?.code) === 3000 && res?.data && typeof res.data === "object") full = res.data;
      }
    } catch (err) { console.warn("[Winny] consent lookup (SDK) failed:", err); }
    if (!full && window.ZOHO?.CREATOR?.API?.invokeUrl) {
      try {
        const url = `https://creator.zoho.in/api/v2/${CONFIG.creator.appOwner}/${CONFIG.creator.appLinkName}/report/${reportName}/${id}?field_config=all`;
        const res = await ZOHO.CREATOR.API.invokeUrl({ url, type: "GET", connectionName: CONFIG.creatorConnectionName });
        const body = typeof res?.data === "string" ? (JSON.parse(res.data) || {}) : (res?.data || res || {});
        if (body?.data && typeof body.data === "object" && !Array.isArray(body.data)) full = body.data;
      } catch (err) { console.warn("[Winny] consent lookup (invokeUrl) failed:", err); }
    }
    console.log(`[Winny] consent for questionnaire record ${id}: listing=${JSON.stringify(r.Data_Sharing_Consent)} full=${JSON.stringify(full?.Data_Sharing_Consent)}`);
    return full ? { ...r, ...full } : r;
  }));
}

async function checkExternalQuestionnaireSubmission(dealId) {
  if (applicationData.stepStatus.questionnaireCompleted) {
    // Even when the overall flag is set, some travellers may still lack a
    // per-traveller confirmation (e.g. one submitted via portal, the other via
    // an external link).  Only skip the Creator query when every individual
    // traveller slot is already confirmed.
    const _units = deriveQuestionnaireUnits();
    const _stMap = applicationData.questionnaire.submittedTravellers || {};
    const _allConfirmed = _units.every(u =>
      u.travellers.every((_, i) => !!(_stMap[u.familyId] || {})[i])
    );
    // On multi-family deals also keep checking until every family's consent is known,
    // otherwise a link-submitted family stays "Consent pending" forever.
    const _consents = applicationData.questionnaire.unitConsents || {};
    const _allConsented = _units.length <= 1 || _units.every(u => !!_consents[u.familyId]);
    if (_allConfirmed && _allConsented) return false;
  }
  if (!dealId) return false;

  // Wait for Creator SDK to initialise (widget SDK handshake can be slow)
  if (!await waitForCreatorApi()) return false;

  // Visitor_Visa_Questionnaire_Sales_Report1 includes both portal and external submissions.
  const reportName = "Visitor_Visa_Questionnaire_Sales_Report1";
  let records = [];

  try {
    // 1. SDK v2 getRecords (may or may not be available in all widget contexts)
    if (window.ZOHO?.CREATOR?.DATA?.getRecords) {
      const res = await ZOHO.CREATOR.DATA.getRecords({
        app_name: CONFIG.creator.appLinkName,
        report_name: reportName,
        criteria: `CRM_ID == "${dealId}"`
      });
      if (Number(res?.code) === 3000) {
        // SDK v2 may return data as a flat array or nested under data.data
        if (Array.isArray(res?.data)) records = res.data;
        else if (Array.isArray(res?.data?.data)) records = res.data.data;
      }
    }

    // 2. Creator REST API via invokeUrl — the proven transport used for CRM calls
    if (!records.length && window.ZOHO?.CREATOR?.API?.invokeUrl) {
      const criteria = encodeURIComponent(`CRM_ID == "${dealId}"`);
      const url = `https://creator.zoho.in/api/v2/${CONFIG.creator.appOwner}/${CONFIG.creator.appLinkName}/report/${reportName}?criteria=${criteria}&max_records=200`;
      const res = await ZOHO.CREATOR.API.invokeUrl({
        url,
        type: "GET",
        connectionName: CONFIG.creatorConnectionName
      });
      const body = typeof res?.data === "string"
        ? (JSON.parse(res.data) || {})
        : (res?.data || res || {});
      if (Array.isArray(body?.data)) records = body.data;
    }

    // 3. SDK v1 getRecords with criteria
    if (!records.length && window.ZOHO?.CREATOR?.API?.getRecords) {
      const res = await ZOHO.CREATOR.API.getRecords({
        accountOwnerName: CONFIG.creator.appOwner,
        appLinkName: CONFIG.creator.appLinkName,
        reportLinkName: reportName,
        criteria: `CRM_ID == "${dealId}"`,
        fromIndex: 1,
        toIndex: 200
      });
      if (Array.isArray(res?.data)) records = res.data;
    }
  } catch (err) {
    console.warn("[Winny] checkExternalQuestionnaireSubmission: Creator query failed:", err);
    return false;
  }

  records = await enrichWithConsent(records.filter(r => !isDraftRecord(r)), reportName);

  if (!applicationData.questionnaire.submittedUnits) {
    applicationData.questionnaire.submittedUnits = {};
  }

  const allUnits = deriveQuestionnaireUnits();
  let changed = false;

  // Populate t.qToken from Questionnaire_Link_Email — tokens are stored in Creator,
  // not in CRM, so travellers arrive without them. Fetch once per deal load and set
  // them on the traveller objects so the per-traveller token check below can fire.
  const qlinkReport = "Questionnaire_Link_Email_Report";
  try {
    let qlinkRecords = [];
    if (window.ZOHO?.CREATOR?.DATA?.getRecords) {
      const res = await ZOHO.CREATOR.DATA.getRecords({
        app_name: CONFIG.creator.appLinkName,
        report_name: qlinkReport,
        criteria: `CRM_ID == "${dealId}"`
      });
      if (Number(res?.code) === 3000) {
        qlinkRecords = Array.isArray(res?.data) ? res.data
          : (Array.isArray(res?.data?.data) ? res.data.data : []);
      }
    }
    if (!qlinkRecords.length && window.ZOHO?.CREATOR?.API?.invokeUrl) {
      const url = `https://creator.zoho.in/api/v2/${CONFIG.creator.appOwner}/${CONFIG.creator.appLinkName}/report/${qlinkReport}?criteria=${encodeURIComponent(`CRM_ID == "${dealId}"`)}&max_records=200`;
      const res = await ZOHO.CREATOR.API.invokeUrl({ url, type: "GET", connectionName: CONFIG.creatorConnectionName });
      const body = typeof res?.data === "string" ? (JSON.parse(res.data) || {}) : (res?.data || res || {});
      qlinkRecords = Array.isArray(body?.data) ? body.data : [];
    }
    if (!qlinkRecords.length && window.ZOHO?.CREATOR?.API?.getRecords) {
      const res = await ZOHO.CREATOR.API.getRecords({
        accountOwnerName: CONFIG.creator.appOwner,
        appLinkName: CONFIG.creator.appLinkName,
        reportLinkName: qlinkReport,
        criteria: `CRM_ID == "${dealId}"`,
        fromIndex: 1,
        toIndex: 200
      });
      qlinkRecords = Array.isArray(res?.data) ? res.data : [];
    }
    const travellerList = applicationData.deal.travellers || [];
    qlinkRecords.forEach(r => {
      const token = String(r.Q_Token || "").trim();
      if (!token) return;
      const travCrmId = String(r.Traveller_ID || "").trim();
      const travName = String(r.Traveller_Name1 || "").trim().toLowerCase();
      let matched = travCrmId
        ? travellerList.find(t => t.crmId && String(t.crmId) === travCrmId)
        : null;
      if (!matched && travName) {
        matched = travellerList.find(t => {
          const tBuilt = `${t.firstName || ""} ${t.lastName || ""}`.trim().toLowerCase();
          return tBuilt && (tBuilt === travName || travName.includes(tBuilt) || tBuilt.includes(travName));
        });
      }
      if (matched && !matched.qToken) {
        matched.qToken = token;
        console.log(`[Winny] Q_Token populated for traveller ${matched.id} (${matched.firstName})`);
      }
    });
  } catch (err) {
    console.warn("[Winny] Failed to load Q_Tokens from Questionnaire_Link_Email:", err);
  }

  function applyRecord(r, familyIdHint) {
    let fg = familyIdHint || String(r.Family_Group || r.family_group || "").trim();

    if (!fg) {
      // Try matching by Primary_Traveller_ID (CRM traveller record ID)
      const ptId = String(r.Primary_Traveller_ID || "").trim();
      if (ptId) {
        const matched = (applicationData.deal.travellers || []).find(t => t.crmId && String(t.crmId) === ptId);
        if (matched) fg = matched.familyId || matched.id || "";
      }
    }

    if (!fg) {
      // Try matching by Client_Name / Traveller_Name
      const recordName = String(r.Client_Name || r.Traveller_Name || "").trim().toLowerCase();
      if (recordName) {
        const matched = (applicationData.deal.travellers || []).find(t => {
          // CRM Traveller_Info only stores combined Name; First_Name/Last_Name may be empty
          const tFull = String(t.name || t.Name || "").trim().toLowerCase();
          const tBuilt = `${t.firstName || ""} ${t.lastName || ""}`.trim().toLowerCase();
          const tName = tFull || tBuilt;
          return tName && (tName === recordName || recordName.includes(tName) || tName.includes(recordName));
        });
        if (matched) {
          // Units are now grouped by familyId — use that as the canonical key
          fg = matched.familyId || matched.id || "";
        }
      }
    }

    if (!fg) {
      // Final fallback: first unsubmitted unit
      const firstOpen = allUnits.find(u =>
        !applicationData.questionnaire.submittedUnits[u.familyId] &&
        !(u.primaryTraveller?.id && applicationData.questionnaire.submittedUnits[u.primaryTraveller.id])
      );
      fg = firstOpen?.familyId || "family-1";
    }

    if (fg && !applicationData.questionnaire.submittedUnits[fg]) {
      // Do NOT mark a multi-traveller unit done from a single batch record.
      // The batch CRM_ID query returns a record for each individual traveller who
      // submitted; one record means only that traveller is done, not the whole family.
      // The per-traveller check below (by token or by name) handles multi-traveller
      // units and only marks done when ALL travellers have matching records.
      const matchedUnit = allUnits.find(u => u.familyId === fg);
      const isMultiTraveller = (matchedUnit?.travellers.length || 0) > 1;
      const hasTokenTravellers = matchedUnit?.travellers.some(t => t.qToken);
      if (!isMultiTraveller && !hasTokenTravellers) {
        applicationData.questionnaire.submittedUnits[fg] = true;
        if (qState.unitCompletions) qState.unitCompletions[fg] = true;
        // Mark traveller index 0 for single-traveller units
        if (!applicationData.questionnaire.submittedTravellers) applicationData.questionnaire.submittedTravellers = {};
        if (!applicationData.questionnaire.submittedTravellers[fg]) applicationData.questionnaire.submittedTravellers[fg] = {};
        applicationData.questionnaire.submittedTravellers[fg][0] = true;
        changed = true;
      }
    }

    // Read Data_Sharing_Consent from Creator record
    const rawConsent = r.Data_Sharing_Consent;
    const consentGiven = rawConsent === true || rawConsent === "true" || rawConsent === "1" || rawConsent === 1 || String(rawConsent || "").toLowerCase() === "yes";
    if (consentGiven && fg) {
      if (!applicationData.questionnaire.unitConsents) applicationData.questionnaire.unitConsents = {};
      if (!applicationData.questionnaire.unitConsents[fg]) {
        applicationData.questionnaire.unitConsents[fg] = true;
        changed = true;
      }
    }
  }

  if (records.length) {
    console.log(`[Winny] Found ${records.length} questionnaire record(s) by CRM_ID for deal ${dealId}`);
    records.forEach(r => applyRecord(r, null));
  }

  // For units still pending, try further lookups — Q_Token then Traveller_Name / Client_Name.
  // This catches records where CRM_ID wasn't saved (admin-entered or URL pre-fill field not configured).
  async function creatorQuery(criteria) {
    return enrichWithConsent(await creatorQueryRaw(criteria), reportName);
  }
  async function creatorQueryRaw(criteria) {
    if (window.ZOHO?.CREATOR?.DATA?.getRecords) {
      const res = await ZOHO.CREATOR.DATA.getRecords({
        app_name: CONFIG.creator.appLinkName,
        report_name: reportName,
        criteria
      });
        if (Number(res?.code) === 3000) {
        const rows = Array.isArray(res?.data) ? res.data : (Array.isArray(res?.data?.data) ? res.data.data : []);
        console.log(`[Winny] creatorQuery SDK v2 criteria="${criteria}" code=${res?.code} count=${rows.length}`);
        if (rows.length) return rows;
      }
    }
    if (window.ZOHO?.CREATOR?.API?.invokeUrl) {
      const url = `https://creator.zoho.in/api/v2/${CONFIG.creator.appOwner}/${CONFIG.creator.appLinkName}/report/${reportName}?criteria=${encodeURIComponent(criteria)}&max_records=200`;
      const res = await ZOHO.CREATOR.API.invokeUrl({ url, type: "GET", connectionName: CONFIG.creatorConnectionName });
      const body = typeof res?.data === "string" ? (JSON.parse(res.data) || {}) : (res?.data || res || {});
      const bodyRows = Array.isArray(body?.data) ? body.data : (Array.isArray(body?.data?.data) ? body.data.data : []);
      console.log(`[Winny] creatorQuery invokeUrl criteria="${criteria}" count=${bodyRows.length}`);
      if (bodyRows.length) return bodyRows;
    }
    if (window.ZOHO?.CREATOR?.API?.getRecords) {
      const res = await ZOHO.CREATOR.API.getRecords({
        accountOwnerName: CONFIG.creator.appOwner,
        appLinkName: CONFIG.creator.appLinkName,
        reportLinkName: reportName,
        criteria,
        fromIndex: 1,
        toIndex: 10
      });
      console.log(`[Winny] creatorQuery SDK v1 criteria="${criteria}" count=${res?.data?.length}`);
      if (Array.isArray(res?.data) && res.data.length) return res.data;
    }
    return [];
  }

  // Helper: find a submission record for a specific traveller from a records array.
  // Matches by Primary_Traveller_ID (CRM traveller ID) first, then Client_Name.
  function findRecordForTraveller(t, recs) {
    const tCrmId = String(t.crmId || "").trim();
    const tBuilt = `${t.firstName || ""} ${t.lastName || ""}`.trim().toLowerCase();
    const tName  = (String(t.name || t.Name || "").trim().toLowerCase()) || tBuilt;
    return recs.find(r => {
      if (tCrmId) {
        const rId = String(r.Primary_Traveller_ID || "").trim();
        if (rId && rId === tCrmId) return true;
      }
      if (tName) {
        const rName = String(r.Client_Name || r.Traveller_Name || "").trim().toLowerCase();
        return rName && (rName === tName || rName.includes(tName) || tName.includes(rName));
      }
      return false;
    });
  }

  // Helper: mark a single traveller confirmed and capture consent from their record.
  function markTravellerConfirmed(unit, travIdx, r) {
    if (!applicationData.questionnaire.submittedTravellers) applicationData.questionnaire.submittedTravellers = {};
    if (!applicationData.questionnaire.submittedTravellers[unit.familyId]) applicationData.questionnaire.submittedTravellers[unit.familyId] = {};
    if (!applicationData.questionnaire.submittedTravellers[unit.familyId][travIdx]) {
      applicationData.questionnaire.submittedTravellers[unit.familyId][travIdx] = true;
      changed = true;
    }
    if (r) {
      const rawConsent = r.Data_Sharing_Consent;
      const consentGiven = rawConsent === true || rawConsent === "true" || rawConsent === "1" || rawConsent === 1 || String(rawConsent || "").toLowerCase() === "yes";
      if (consentGiven) {
        if (!applicationData.questionnaire.unitConsents) applicationData.questionnaire.unitConsents = {};
        if (!applicationData.questionnaire.unitConsents[unit.familyId]) {
          applicationData.questionnaire.unitConsents[unit.familyId] = true;
          changed = true;
        }
      }
    }
  }

  // Helper: mark entire unit done if every traveller is now confirmed.
  function promoteUnitIfAllDone(unit) {
    if (applicationData.questionnaire.submittedUnits[unit.familyId]) return;
    const stMap = (applicationData.questionnaire.submittedTravellers || {})[unit.familyId] || {};
    if (unit.travellers.every((_, i) => stMap[i])) {
      applicationData.questionnaire.submittedUnits[unit.familyId] = true;
      if (qState.unitCompletions) qState.unitCompletions[unit.familyId] = true;
      changed = true;
    }
  }

  // Step 1: match each traveller against the batch records already fetched by CRM_ID.
  // These records are actual questionnaire submissions — presence of a matching record
  // confirms the traveller filled and submitted the form.
  if (records.length) {
    allUnits.forEach(unit => {
      if (applicationData.questionnaire.submittedUnits[unit.familyId]) return;
      unit.travellers.forEach((t, travIdx) => {
        const r = findRecordForTraveller(t, records);
        if (r) {
          console.log(`[Winny] Traveller ${t.id || t.firstName} (idx ${travIdx}) confirmed via batch record`);
          markTravellerConfirmed(unit, travIdx, r);
        }
      });
      promoteUnitIfAllDone(unit);
    });
  }

  // Step 2: for travellers still unconfirmed, query Creator individually.
  // This catches submissions where CRM_ID wasn't saved in the questionnaire record
  // (e.g. admin-entered or pre-fill URL misconfigured).
  const pendingUnits = allUnits.filter(u => !applicationData.questionnaire.submittedUnits[u.familyId]);
  console.log(`[Winny] ${pendingUnits.length} unit(s) still pending after batch match`);
  for (const unit of pendingUnits) {
    const stMap = (applicationData.questionnaire.submittedTravellers || {})[unit.familyId] || {};
    for (let travIdx = 0; travIdx < unit.travellers.length; travIdx++) {
      if (stMap[travIdx]) continue; // already confirmed from batch
      const t = unit.travellers[travIdx];
      const tCrmId = String(t.crmId || "").trim();
      const tBuilt = `${t.firstName || ""} ${t.lastName || ""}`.trim();
      const tName  = String(t.name || t.Name || "").trim() || tBuilt;
      let rows = [];
      try {
        if (tCrmId) rows = (await creatorQuery(`Primary_Traveller_ID == "${tCrmId}"`)).filter(r => !isDraftRecord(r));
      } catch (e) { console.warn(`[Winny] Primary_Traveller_ID lookup failed for ${t.id}:`, e); }
      if (!rows.length && tName && dealId) {
        try { rows = (await creatorQuery(`CRM_ID == "${dealId}" && Client_Name == "${tName}"`)).filter(r => !isDraftRecord(r)); }
        catch (e) { console.warn(`[Winny] Name lookup failed for ${t.id}:`, e); }
      }
      if (rows.length) {
        console.log(`[Winny] Traveller ${t.id || tName} (idx ${travIdx}) confirmed via individual Creator query`);
        markTravellerConfirmed(unit, travIdx, rows[0]);
      } else {
        console.warn(`[Winny] No questionnaire record found for traveller ${t.id || tName} in unit ${unit.familyId}`);
      }
    }
    promoteUnitIfAllDone(unit);
  }

  const anyConfirmed = Object.values(applicationData.questionnaire.submittedTravellers || {})
    .some(m => Object.values(m).some(Boolean));
  if (anyConfirmed && !applicationData.stepStatus.anyQuestionnaireSubmitted) {
    applicationData.stepStatus.anyQuestionnaireSubmitted = true;
    changed = true;
  }

  const allDone = allUnits.length === 0 ||
    allUnits.every(u => applicationData.questionnaire.submittedUnits[u.familyId]);

  if (allDone && !applicationData.stepStatus.questionnaireCompleted) {
    applicationData.stepStatus.questionnaireCompleted = true;
    const firstWithId = records.find(r => r.ID);
    if (firstWithId && !applicationData.questionnaire.creatorRecordId) {
      applicationData.questionnaire.creatorRecordId = String(firstWithId.ID);
    }
    changed = true;
  }

  if (changed) saveDraft(false);
  return changed;
}

// ── fetchQCreatorRecord ────────────────────────────────────────────────────
// Fetches all questionnaire records for the deal, then returns the best match
// for the given unit key (familyId/id). Falls back to name matching so external
// pre-fill submissions (which may have a different Family_Group value) are found.
// After finding the right record, fetches it again by ID against the form (not
// the report) so ALL form fields are returned, not just the report's columns.
async function fetchQCreatorRecord(dealId, unitKey) {
  if (!dealId) return null;
  // Records the server already read for consented families (portal users can't query link-submitted ones).
  const serverRec = unitKey && window.__winnyServerQRecords?.[unitKey];
  if (serverRec && typeof serverRec === "object") return serverRec;
  const reportName = "Visitor_Visa_Questionnaire_Sales_Report1";
  const formName   = CONFIG.creator.formLinkNames.questionnaire;
  let allRecords = [];

  try {
    // SDK v2: res = { code: 3000, data: [...records] }
    if (window.ZOHO?.CREATOR?.DATA?.getRecords) {
      const res = await ZOHO.CREATOR.DATA.getRecords({
        app_name: CONFIG.creator.appLinkName,
        report_name: reportName,
        criteria: `CRM_ID == "${dealId}"`,
        sort_by: "Added_Time",
        sort_order: "desc",
        page: 1,
        page_size: 50
      });
      if (Number(res?.code) === 3000 && Array.isArray(res?.data)) allRecords = res.data;
    }

    // invokeUrl: res.data is JSON string or { code, data: [...records] }
    if (!allRecords.length && window.ZOHO?.CREATOR?.API?.invokeUrl) {
      const url = `https://creator.zoho.in/api/v2/${CONFIG.creator.appOwner}/${CONFIG.creator.appLinkName}/report/${reportName}?criteria=${encodeURIComponent(`CRM_ID == "${dealId}"`)}&sort_by=Added_Time&sort_order=desc&page=1&page_size=50`;
      const res = await ZOHO.CREATOR.API.invokeUrl({ url, type: "GET", connectionName: CONFIG.creatorConnectionName });
      const body = typeof res?.data === "string" ? (JSON.parse(res.data) || {}) : (res?.data || res || {});
      if (Array.isArray(body?.data)) allRecords = body.data;
    }
  } catch (err) {
    console.warn("[Winny] fetchQCreatorRecord: Creator query failed:", err);
  }

  // Fallback: external-link submissions may have no CRM_ID — try Q_Token and Primary_Traveller_ID
  if (!allRecords.length && unitKey) {
    const units = deriveQuestionnaireUnits();
    const unit = units.find(u => u.familyId === unitKey);
    const token = unit?.travellers.find(t => t.qToken)?.qToken;
    const travCrmId = unit?.primaryTraveller?.crmId || "";
    const tryFallback = async (criteria) => {
      try {
        if (window.ZOHO?.CREATOR?.DATA?.getRecords) {
          const r = await ZOHO.CREATOR.DATA.getRecords({ app_name: CONFIG.creator.appLinkName, report_name: reportName, criteria });
          if (Number(r?.code) === 3000 && Array.isArray(r?.data) && r.data.length) return r.data;
        }
        if (window.ZOHO?.CREATOR?.API?.invokeUrl) {
          const url = `https://creator.zoho.in/api/v2/${CONFIG.creator.appOwner}/${CONFIG.creator.appLinkName}/report/${reportName}?criteria=${encodeURIComponent(criteria)}&page_size=10`;
          const r = await ZOHO.CREATOR.API.invokeUrl({ url, type: "GET", connectionName: CONFIG.creatorConnectionName });
          const b = typeof r?.data === "string" ? (JSON.parse(r.data) || {}) : (r?.data || r || {});
          if (Array.isArray(b?.data) && b.data.length) return b.data;
        }
      } catch (_) {}
      return [];
    };
    if (token) allRecords = await tryFallback(`Q_Token == "${token}"`);
    if (!allRecords.length && travCrmId) allRecords = await tryFallback(`Primary_Traveller_ID == "${travCrmId}"`);
  }

  allRecords = allRecords.filter(r => !isDraftRecord(r));
  if (!allRecords.length) return null;

  // Find best-matching record (report gives us the ID; then we re-fetch by ID for full fields)
  let matched = null;

  // 1. Exact Family_Group match
  matched = allRecords.find(r => String(r.Family_Group || "").trim() === unitKey) || null;

  // 2. Name match — look up the traveller for this unit and match by Client_Name
  if (!matched && unitKey) {
    const traveller = (applicationData.deal.travellers || []).find(
      t => (t.id || t.familyId || "family-1") === unitKey
    );
    if (traveller) {
      const tFirst = (traveller.firstName || "").trim().toLowerCase();
      const tLast  = (traveller.lastName  || "").trim().toLowerCase();
      matched = allRecords.find(r => {
        const rName = String(r.Client_Name || "").trim().toLowerCase();
        return rName && tFirst && (rName.includes(tFirst) || (tLast && rName.includes(tLast)));
      }) || null;
    }
  }

  // 3. Single record — use it regardless, unless the deal has several families
  // (that one record may belong to a different family)
  if (!matched && allRecords.length === 1 && deriveQuestionnaireUnits().length <= 1) matched = allRecords[0];

  // 4. For "family-1" default units, use the record with empty/missing Family_Group
  if (!matched && (!unitKey || unitKey === "family-1")) {
    matched = allRecords.find(r => !String(r.Family_Group || "").trim()) || null;
  }

  if (!matched) return null;

  // Re-fetch by record ID with field_config=all to get every form field.
  // Default field_config is "quick_view" which only returns visible columns.
  const recordId = String(matched.ID || matched.id || "").trim();
  if (!recordId) return matched;

  try {
    // SDK v2 getRecordById — report_name + field_config:"all" returns every field
    if (window.ZOHO?.CREATOR?.DATA?.getRecordById) {
      const res = await ZOHO.CREATOR.DATA.getRecordById({
        app_name: CONFIG.creator.appLinkName,
        report_name: reportName,
        id: recordId,
        field_config: "all"
      });
      if (Number(res?.code) === 3000 && res?.data && typeof res.data === "object") {
        console.log(`[Winny] fetchQCreatorRecord: full record via getRecordById (${Object.keys(res.data).length} fields)`);
        return res.data;
      }
    }

    // invokeUrl fallback: REST API with field_config=all
    if (window.ZOHO?.CREATOR?.API?.invokeUrl) {
      const url = `https://creator.zoho.in/api/v2/${CONFIG.creator.appOwner}/${CONFIG.creator.appLinkName}/report/${reportName}/${recordId}?field_config=all`;
      const res = await ZOHO.CREATOR.API.invokeUrl({ url, type: "GET", connectionName: CONFIG.creatorConnectionName });
      const body = typeof res?.data === "string" ? (JSON.parse(res.data) || {}) : (res?.data || res || {});
      const rec = body?.data;
      if (rec && typeof rec === "object" && !Array.isArray(rec)) {
        console.log(`[Winny] fetchQCreatorRecord: full record via invokeUrl (${Object.keys(rec).length} fields)`);
        return rec;
      }
    }
  } catch (err) {
    console.warn("[Winny] fetchQCreatorRecord: by-ID fetch failed, falling back to list record:", err);
  }

  return matched;
}

// ── qRecordToTravellerAnswers ───────────────────────────────────────────────
// Turns one Creator questionnaire record (e.g. a traveller's link submission) back into
// the portal's per-traveller answer shape, so the locked fill-in pages can show it.
// Inverse of the maps used by saveQuestionnaire; approximate where the record is lossy.
function qRecordToTravellerAnswers(r) {
  const flat = (v) => {
    if (v === null || v === undefined || v === "") return [];
    const arr = Array.isArray(v) ? v : [v];
    return arr.map(x => x && typeof x === "object" ? (x.display_value || x.value || "") : String(x)).map(x => String(x).trim()).filter(Boolean);
  };
  const text = (v) => flat(v).join(", ");
  const norm = (x) => String(x).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const pickKey = (map, v) => { const n = norm(text(v)); return n ? (Object.keys(map).find(k => norm(map[k]) === n) || "") : ""; };
  const multi = (map, v) => {
    const got = flat(v).map(norm); const out = {};
    Object.keys(map).forEach(k => { if (got.includes(norm(map[k]))) out[k] = true; });
    return out;
  };
  const yn = (v) => { const t = text(v).toLowerCase(); return t === "yes" ? "yes" : t === "no" ? "no" : ""; };
  const first = (...vals) => { for (const v of vals) { if (flat(v).length) return v; } return ""; };

  const fundMap = { "Some one else will pay for me (sponsor or 3rd party)": "sponsor", "My Inviter": "inviter", "Self-funded": "self" };
  const funding = flat(r.How_will_you_be_funding_your_trip).map(x => fundMap[x]).filter(Boolean);

  const occMulti = { ...multi(occMapPrimary, first(r.What_is_your_current_occupation, r.Please_select_employment_source_of_income_of_your_spouse)) };
  const itrRaw = text(first(r.Do_your_ITRs_from_the_last_two_years_reflect_your_current_occupation, r.Do_your_spouse_s_ITRs_from_the_last_two_years_reflect_their_occupation)).toLowerCase();
  const itr = itrRaw === "yes" ? "yes" : itrRaw === "not sure" ? "notsure" : itrRaw === "i do not file itr" ? "nofile" : itrRaw === "no" ? "no" : "";
  const bizKey = pickKey(bizTypeMap, first(r.What_type_of_business_do_you_own, r.Please_select_your_spouse_s_ownership_type_in_business));
  // The link form lets several sponsor occupations be ticked and words them a little differently;
  // the portal holds one, so take the first value that can be mapped.
  const soccKeys = [];
  for (const v of flat(r.What_is_your_financial_sponsor_s_current_occupation)) {
    const n = norm(v);
    const exact = Object.keys(sponsorOccupMap).find(k => norm(sponsorOccupMap[k]) === n);
    const k = exact === "freelancer" ? "business" : (exact === "student" || exact === "unemployed") ? "other" : exact
      || (/business|self/.test(n) ? "business" : /retire/.test(n) ? "retired" : /homemaker|housewife/.test(n) ? "homemaker" : /employ|job|salar/.test(n) ? "employed" : n ? "other" : "");
    if (k && !soccKeys.includes(k)) soccKeys.push(k);
  }
  const sponsorOcc = soccKeys[0] || "";

  const finance = {
    funding,
    sponsorType: pickKey(sponsorMap, r.Who_is_the_Financial_Sponsor),
    sponsorOccup: sponsorOcc,
    sponsorBizType: pickKey(sponsorBizTypeMap, r.What_type_of_business_do_your_financial_sponsor_own),
    fundsRange: pickKey(fundsRangeMap, r.How_much_liquid_funds_available_to_you_to_support_your_trip),
    moreInfo: text(r.Please_provide_more_information_about_selection),
    itr,
    bizType: bizKey,
    spouseBizType: bizKey,
    otherAssetDesc: text(r.Please_provide_which_type_of_other_assets_do_you_own),
    otherInvestment: text(r.Please_provide_which_type_of_other_investments_do_you_have),
    otherIncomeDesc: text(r.Please_describe_your_spouse_s_other_source_of_income_employment_which_is_not_listed_above),
    multiAnswers: {
      ...soccKeys.reduce((o, k) => { o["socc-" + k] = true; return o; }, {}),
      ...occMulti,
      ...multi(assetMap, r.Please_select_the_types_of_immovable_property_you_own_in_India),
      ...multi(investMap, r.Please_select_what_kind_of_liquid_investment_you_hold),
      ...multi(sponsorInvestMap, r.What_liquid_investments_does_the_financial_sponsor_hold_select_all_that_apply),
    },
  };

  // Refusal / border details were merged with " | " on save — split them back.
  let refusalDetail = "", borderDetail = "";
  text(r.Provide_details_in_Refused_data).split(" | ").forEach(part => {
    if (/^Visa refusal:/i.test(part)) refusalDetail = part.replace(/^Visa refusal:\s*/i, "");
    else if (/^Border\/immigration:/i.test(part)) borderDetail = part.replace(/^Border\/immigration:\s*/i, "");
    else if (part.trim() && !refusalDetail) refusalDetail = part.trim();
  });
  const history = {
    prevTravel: yn(first(r.Own_Travel_History, r.Has_your_spouse_ever_visited_any_country_other_than_their_country_of_nationality)),
    usaVisa: yn(first(r.Do_you_currently_hold_valid_USA_Visa, r.Does_your_spouse_hold_a_currently_valid_USA_Visa)),
    refusal: yn(first(r.Do_you_have_any_previous_visa_refusals, r.Has_your_spouse_received_previous_visa_refusals)),
    border: yn(first(r.Own_Entry_Refusal, r.For_any_country_has_your_spouse_ever_been_refused_entry_at_the_border_deported_stayed_beyond_valid)),
    criminalRecord: yn(first(r.Own_Criminal_Record, r.Has_your_spouse_ever_had_any_criminal_convictions_driving_offences_outstanding_criminal_proceeding)),
    refusalDetail, borderDetail,
    criminalDetail: text(r.Provide_details_in_Criminal_Record),
  };
  const ties = { multiAnswers: multi(tiesMap, r.Business_Data) };
  return { finance, history, ties };
}

// ── qRecordToTripAnswers ────────────────────────────────────────────────────
// The trip / inviter answers of one Creator record, in the shape the portal keeps per traveller
// (applicationData.questionnaire.unitShared[key]). Inverse of the trip part of saveQuestionnaire.
function qRecordToTripAnswers(r) {
  const flat = (v) => {
    if (v === null || v === undefined || v === "") return [];
    const arr = Array.isArray(v) ? v : [v];
    return arr.map(x => x && typeof x === "object" ? (x.display_value || x.value || "") : String(x)).map(x => String(x).trim()).filter(Boolean);
  };
  const text = (v) => flat(v).join(", ");
  const norm = (x) => String(x).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const pickKey = (map, v) => { const n = norm(text(v)); return n ? (Object.keys(map).find(k => norm(map[k]) === n) || "") : ""; };
  const keysOf = (map, v) => flat(v).map(x => Object.keys(map).find(k => norm(map[k]) === norm(x)) || "").filter(Boolean);
  const isoDate = (v) => {
    const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(text(v));
    if (!m) return "";
    const mon = ["jan","feb","mar","apr","may","jun","jul","aug","sep","oct","nov","dec"].indexOf(m[2].toLowerCase());
    return mon < 0 ? "" : `${m[3]}-${String(mon + 1).padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  };
  const countries = flat(r.Applying_for_Country1);
  if (!countries.length && text(r.Applying_for_Country)) countries.push(text(r.Applying_for_Country));
  const entry = isoDate(r.Approx_Travel_Start_Date) || isoDate(r.What_is_your_intended_travel_date) || isoDate(r.When_do_you_intend_to_travel);
  const exit = isoDate(r.Approx_Travel_End_Date);
  const travelDates = {};
  if (countries.length && (entry || exit)) {
    travelDates[countries[0]] = { entry, exit: countries.length === 1 ? exit : "" };
    if (countries.length > 1) travelDates[countries[countries.length - 1]] = { entry: "", exit };
  }
  const yes = (v) => { const t = text(v).toLowerCase(); return t === "yes" ? "yes" : t === "no" ? "no" : ""; };
  return {
    applyingCountries: countries.join(", "),
    purpose: keysOf(purposeMap, r.What_is_the_purpose_of_your_visit),
    purposeOther: text(r.Please_describe_your_exact_purpose_of_visit),
    functionType: pickKey(functionTypeMap, r.Please_indicate_the_type_of_function_you_will_attend),
    maritalStatus: pickKey(maritalStatusMap, r.Marital_Status),
    arrangements: yes(r.Do_you_have_specific_travel_plans_or_a_pre_planned_itinerary),
    travelDates,
    inviter: keysOf(inviterMap, r.Who_is_inviting_you),
    inviterRelation: pickKey(inviterRelationMap, r.Is_the_inviter_related_to_you_directly_or_through_your_spouse),
    inviterStatus: pickKey(inviterStatusMap, r.What_is_the_inviter_s_immigration_status),
    invitationLetter: yes(r.Do_you_have_or_will_you_have_invitation_letter_for_your_visit),
    inviterOccup: pickKey(inviterOccupMap, r.What_is_your_inviter_s_current_occupation),
    multiAnswers: {},
  };
}

export { qRecordToTravellerAnswers, qRecordToTripAnswers };

export { submitQuestionnaire, saveQuestionnaire, checkExternalQuestionnaireSubmission, fetchQCreatorRecord };
