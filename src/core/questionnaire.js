// ─────────────────────────────────────────────────────────────────────────
// Questionnaire engine — copied VERBATIM from the original widget.
// This 6-section flow is intensely DOM-imperative (inline q* handlers, section
// show/hide navigation, dependent-block toggles). To preserve UI + logic exactly
// it is rendered as an "island": renderQuestionnaireHTML() returns the original's
// HTML, the <Questionnaire> component injects it and exposes the q* handlers on
// window, and rerenderQuestionnaire() re-injects (the two original
// renderQuestionnaire() self-calls). Mechanical changes only:
//   • the two `qs("#stepQuestionnaire").innerHTML = …; return;` → `return …;`
//   • the q* helpers' `rerenderQuestionnaire();` → `rerenderQuestionnaire();`
// ─────────────────────────────────────────────────────────────────────────
import { applicationData, state } from "../store/runtime.js";
import { escapeHtml, setByPath } from "../lib/utils.js";
import { markAutoSavePending, toast, openModal, openWideModal, showLoader, hideLoader } from "../lib/ui.js";
import { saveDraft } from "./drafts.js";
import { sendQuestionnaireEmail } from "../api/deal.js";
import { submitQuestionnaire, fetchQCreatorRecord, checkExternalQuestionnaireSubmission, qRecordToTravellerAnswers, qRecordToTripAnswers } from "../api/questionnaire.js";
import { SCHENGEN_COUNTRIES } from "../config/config.js";
import { isAdultTraveller } from "./terms.js";

// The component registers its re-inject callback here; the original called
// renderQuestionnaire() to rebuild #stepQuestionnaire in place.
let _rerender = () => {};
export function registerQuestionnaireRerender(fn) { _rerender = fn || (() => {}); }
export function rerenderQuestionnaire() { _rerender(); }

// ── deriveQuestionnaireUnits ───────────────────────────────────────────────
// Groups the deal's travellers into questionnaire units based on familyId.
//   Individual booking (1 traveller, no familyId)  → 1 unit
//   Family / Couple (all share the same familyId)   → 1 unit
//   Friends / Group / Corporate (each own familyId) → 1 unit per traveller
//   Two families in one booking                     → 1 unit per family
// Returns an ordered array of unit descriptors so the questionnaire step
// can show an overview and render each unit's form independently.
export function deriveQuestionnaireUnits() {
  const travellers = applicationData.deal.travellers || [];
  const familyMap = new Map();
  travellers.forEach((t) => {
    // Group by family so co-travellers share one unit and see each other's data
    const fid = t.familyId || "family-1";
    if (!familyMap.has(fid)) familyMap.set(fid, []);
    familyMap.get(fid).push(t);
  });

  const isMulti = familyMap.size > 1;
  const units = [];
  let idx = 0;
  for (const [familyId, members] of familyMap) {
    const primary =
      members.find((t) => t.type === "Primary Applicant") || members[0] || {};
    const primaryName =
      `${primary.firstName || ""} ${primary.lastName || ""}`.trim() ||
      "Applicant";
    let label;
    if (!isMulti) {
      label =
        members.length === 1
          ? primaryName
          : `${primary.firstName || "Your"} Family`;
    } else {
      label = members.length > 1 ? `${primaryName} & Family` : primaryName;
    }
    const minorOnly = members.every((t) => !isAdultTraveller(t));
    units.push({
      familyId,
      label,
      primaryTraveller: primary,
      travellers: members,
      minorOnly,
      index: idx,
    });
    idx++;
  }
  return units;
}

// ── Portal user family identification ─────────────────────────────────────
// Returns the familyId of the logged-in portal user by matching their email
// against the travellers list. Falls back to the first traveller's family.
export function getPortalUserFamilyId() {
  const userEmail = (applicationData.customer?.email || "").toLowerCase().trim();
  const travellers = applicationData.deal?.travellers || [];
  if (userEmail) {
    const matched = travellers.find(t => t.email && t.email.toLowerCase().trim() === userEmail);
    if (matched?.familyId) return matched.familyId;
  }
  return travellers[0]?.familyId || "family-1";
}

// ── Per-unit shared-data helpers ───────────────────────────────────────────
// Trip-level fields (purpose, maritalStatus, travelDates, …) are stored flat
// in applicationData.questionnaire and always reflect the ACTIVE unit.
// On unit switch these helpers save/restore them so each unit keeps its own answers.
const UNIT_SHARED_KEYS = [
  "applyingCountries","purpose","purposeOther","functionType","maritalStatus",
  "arrangements","travelDates","inviter","inviterRelation","inviterStatus",
  "invitationLetter","inviterOccup","multiAnswers",
];

// The financial sponsor's occupation can have several answers, kept as multiAnswers keys "socc-<value>".
// Older drafts stored one value in fin.sponsorOccup; that is carried over here.
const SPONSOR_OCC_KEYS = ["employed", "business", "retired", "homemaker", "other"];
function qSponsorOccupSelected(fin) {
  const m = (fin && fin.multiAnswers) || {};
  const keys = SPONSOR_OCC_KEYS.filter((k) => m["socc-" + k]);
  if (!keys.length && fin && fin.sponsorOccup) keys.push(fin.sponsorOccup);
  return keys;
}

function qSaveUnitSharedData(key) {
  if (!key) return;
  if (!applicationData.questionnaire.unitShared) applicationData.questionnaire.unitShared = {};
  const snap = {};
  UNIT_SHARED_KEYS.forEach((k) => {
    const v = applicationData.questionnaire[k];
    snap[k] = Array.isArray(v) ? [...v] : (v && typeof v === "object" ? { ...v } : v);
  });
  applicationData.questionnaire.unitShared[key] = snap;
}

// Loads the trip answers stored under `key` into the flat fields. When this traveller has none yet,
// they start as a copy of `fallbackKey`'s answers, narrowed to the countries this traveller is going to.
function qLoadUnitSharedData(key, fallbackKey, ownCountries) {
  if (!key) return;
  const store = applicationData.questionnaire.unitShared || {};
  let snap = store[key];
  if (!snap && fallbackKey && store[fallbackKey]) {
    snap = JSON.parse(JSON.stringify(store[fallbackKey]));
    if (ownCountries && ownCountries.length) {
      const base = String(snap.applyingCountries || "").split(",").map((c) => c.trim()).filter(Boolean);
      const own = base.filter((c) => ownCountries.includes(c));
      if (own.length) {
        snap.applyingCountries = own.join(", ");
        const dates = snap.travelDates || {};
        snap.travelDates = Object.keys(dates).filter((c) => own.includes(c)).reduce((o, c) => { o[c] = dates[c]; return o; }, {});
      }
    }
  }
  snap = snap || {};
  UNIT_SHARED_KEYS.forEach((k) => {
    const def = (k === "purpose" || k === "inviter") ? [] : (k === "travelDates" || k === "multiAnswers") ? {} : "";
    applicationData.questionnaire[k] = snap[k] !== undefined ? snap[k] : def;
  });
}

// Every adult traveller keeps their own Your Trip / Inviter answers. The first traveller (and any
// child, who is not asked these pages) uses the family's key; the others use "<family>::<travellerId>".
function qSharedKeyFor(unit, travIdx) {
  const t = unit && unit.travellers ? unit.travellers[travIdx] : null;
  if (!unit || travIdx === 0 || !t || isQuestionnaireChild(t)) return unit ? unit.familyId : "";
  return `${unit.familyId}::${t.id}`;
}

// Makes the flat trip fields belong to the given traveller: saves them under whoever had them
// before, then loads (or pre-fills) the target's. Call it BEFORE changing qState.activeUnitIndex.
function qActivateShared(units, unitIdx, travIdx, force) {
  const q = applicationData.questionnaire;
  const unit = units[unitIdx];
  if (!unit) return;
  const prevUnit = units[qState.activeUnitIndex];
  const prevKey = q.activeSharedKey || (prevUnit ? prevUnit.familyId : "");
  const key = qSharedKeyFor(unit, travIdx);
  // "force" is used when opening the read-only view: a saved draft can claim this key is already
  // active while the flat fields still hold another family's answers, so always load them.
  if (prevKey === key && !force) { q.activeSharedKey = key; return; }
  if (prevKey && prevKey !== key) qSaveUnitSharedData(prevKey);
  const own = (unit.travellers[travIdx] && unit.travellers[travIdx].countries) || [];
  qLoadUnitSharedData(key, key !== unit.familyId ? unit.familyId : "", own);
  q.activeSharedKey = key;
}

// Outside the form the flat fields hold the family's (first traveller's) answers again.
function qRestoreFamilyShared() {
  const q = applicationData.questionnaire;
  const key = q.activeSharedKey;
  if (!key || key.indexOf("::") < 0) return;
  const fam = key.split("::")[0];
  qSaveUnitSharedData(key);
  qLoadUnitSharedData(fam);
  q.activeSharedKey = fam;
}

// ── qState ─────────────────────────────────────────────────────────────────
    let qState = {
  currentSection:  0,
  completedSections: [],
  activeUnitIndex: 0,       // which unit is currently being filled
  activeTravellerIndex: 0,  // which traveller within the unit is currently being answered
  unitCompletions: {},      // { familyId: true } — units whose questionnaire was submitted
  lockedView: false,        // true → show the submitted form pages read-only
  lockedCommon: false,      // true → show the common questions page read-only
  hydratedIds: [],          // travellers whose answers were loaded from their Creator record for the locked view
  hydratedTripKeys: [],     // their trip/inviter answers, loaded the same way
  privateIds: [],           // travellers who submitted via link and whose answers cannot be read here
  viewMode: "auto",         // "auto" → overview for multi-unit, form for single-unit; "form" → force form
};

// ── Unit navigation handlers ───────────────────────────────────────────────
export function qStartUnit(idx) {
  const units = deriveQuestionnaireUnits();
  if (idx < 0 || idx >= units.length) return;

  // Save the previous traveller's trip answers and load this unit's first traveller's
  qActivateShared(units, idx, 0);

  qState.activeUnitIndex = idx;
  qState.activeTravellerIndex = 0;
  qState.viewMode = "form";
  qState.currentSection = 0;
  qState.completedSections = [];

  // Stamp first-started time on primary traveller for "in progress" tracking
  const targetUnit = units[idx];
  if (targetUnit) {
    const primary = targetUnit.primaryTraveller || targetUnit.travellers[0];
    if (primary && !primary.qStartedAt) {
      primary.qStartedAt = new Date().toISOString();
      markAutoSavePending();
    }
  }

  rerenderQuestionnaire();
}

export function qBackToOverview() {
  const units = deriveQuestionnaireUnits();
  const currentUnit = units[qState.activeUnitIndex];
  if (currentUnit) qSaveUnitSharedData(applicationData.questionnaire.activeSharedKey || currentUnit.familyId);
  qState.viewMode = "auto";
  rerenderQuestionnaire();
}

export function qStartTraveller(unitIdx, travIdx) {
  const units = deriveQuestionnaireUnits();
  if (unitIdx < 0 || unitIdx >= units.length) return;
  const unit = units[unitIdx];
  if (!unit || travIdx < 0 || travIdx >= unit.travellers.length) return;
  qActivateShared(units, unitIdx, travIdx);
  qState.activeUnitIndex = unitIdx;
  qState.activeTravellerIndex = travIdx;
  qState.viewMode = "form";
  qState.currentSection = 0;
  qState.completedSections = [];
  const trav = unit.travellers[travIdx];
  if (trav && !trav.qStartedAt) {
    trav.qStartedAt = new Date().toISOString();
    markAutoSavePending();
  }
  rerenderQuestionnaire();
}

// ── Consent helper ─────────────────────────────────────────────────────────
// Returns true if the coordinator may see this unit's data.
// Only gated for friends/corporate multi-unit applications.
export function unitHasConsent(familyId) {
  const appType = (applicationData.deal.applicationType || "").toLowerCase();
  if (appType !== "corporate" && appType !== "friends") return true;
  const units = deriveQuestionnaireUnits();
  if (units.length <= 1) return true;
  return !!((applicationData.questionnaire.unitConsents || {})[familyId]);
}

// ── Unit overview panel ────────────────────────────────────────────────────
function renderUnitOverviewHTML(units) {
  qRestoreFamilyShared();
  // Restore unit completions from persisted submittedUnits (survives page reload).
  // Reset first so stale keys from a previously-loaded application don't linger.
  const persistedUnits = applicationData.questionnaire.submittedUnits || {};
  qState.unitCompletions = {};
  Object.keys(persistedUnits).forEach((fid) => { qState.unitCompletions[fid] = true; });

  const allDone = units.every((u) => qState.unitCompletions[u.familyId]);
  const doneCount = units.filter((u) => qState.unitCompletions[u.familyId]).length;

  // Re-check Creator for any externally/previously submitted units not yet reflected in state
  if (!allDone && applicationData.deal.crmDealId) {
    checkExternalQuestionnaireSubmission(applicationData.deal.crmDealId)
      .then(changed => { if (changed) rerenderQuestionnaire(); })
      .catch(() => {});
  }

  function fmtUrgency(iso, status) {
    if (!iso) return status === "not-started" ? "No activity yet" : "";
    const d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    const diff = Date.now() - d.getTime();
    const mins = Math.floor(diff / 60000);
    if (mins < 1)   return "Just now";
    if (mins < 60)  return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24)   return `${hrs}h ago`;
    const days = Math.floor(hrs / 24);
    if (days === 1) return status === "link-sent" ? "1 day, no response" : "1 day ago";
    if (days < 30)  return status === "link-sent" ? `${days} days, no response` : `${days} days ago`;
    return `${Math.floor(days / 30)} months ago`;
  }

  const rows = units.map((u) => {
    const done = qState.unitCompletions[u.familyId];
    const linkTrav = u.travellers.find((t) => t.qToken) || u.primaryTraveller;
    const unitFillMode = u.travellers.some((t) => t.qFillMode === "link" && t.qToken)
      ? "link"
      : (u.travellers[0]?.qFillMode || "owner");

    const memberNames = u.travellers
      .map((t) => `${t.firstName || ""} ${t.lastName || ""}`.trim())
      .filter(Boolean)
      .join(", ");

    // Per-unit link state (read from first traveller in unit)
    const unitToken    = linkTrav?.qToken || "";
    const unitLinkSent = u.travellers.some((t) => t.qLinkSent);
    const fid = escapeHtml(u.familyId);

    // Status indicator — 5-state with last-updated time
    const unitStarted     = u.travellers.some(t => t.qStartedAt);
    const unitLinkSentAt  = u.travellers.map(t => t.qLinkSentAt).filter(Boolean).sort().pop() || "";
    const unitStartedAt   = u.travellers.map(t => t.qStartedAt).filter(Boolean).sort().pop() || "";
    const unitSubmittedAt = (applicationData.questionnaire.submittedUnitsAt || {})[u.familyId] || "";

    const status = done
      ? (!applicationData.stepStatus.documentsCompleted ? "docs-pending" : "submitted")
      : (unitFillMode === "link" && unitLinkSent) ? "link-sent"
      : unitStarted ? "in-progress"
      : "not-started";

    const lastUpdated = done ? (unitSubmittedAt || applicationData.lastSavedAt)
      : unitLinkSentAt || unitStartedAt || "";

    const _sMap = {
      "not-started": { label:"Not Started",  bg:"#f3f4f6", color:"#374151", border:"#d1d5db", accent:"#e24b4a",    row:"background:#fef2f2" },
      "link-sent":   { label:"Link Sent",    bg:"#fffbeb", color:"#92400e", border:"#fde68a", accent:"#f59e0b",      row:"background:#fffbeb" },
      "in-progress": { label:"In Progress",  bg:"#eff6ff", color:"#1d4ed8", border:"#bfdbfe", accent:"#3b82f6",      row:"background:#f0f9ff" },
      "submitted":   { label:"Submitted",    bg:"#ecfdf5", color:"#065f46", border:"#6ee7b7", accent:"var(--teal)",  row:"background:#f0fdf4" },
      "docs-pending":{ label:"Docs Pending", bg:"#fff7ed", color:"#9a3412", border:"#fdba74", accent:"#f97316",      row:"background:#fff7ed" },
    };
    const _s = _sMap[status];
    const rowBg = _s.row;
    const accentColor = _s.accent;
    const urgencyText = fmtUrgency(lastUpdated, status);
    const statusPill = `<span style="display:inline-block;font-size:11px;font-weight:600;padding:2px 9px;border-radius:99px;background:${_s.bg};color:${_s.color};border:1px solid ${_s.border}">${_s.label}</span>`;

    // Resend button — inline for stalled link-sent rows
    const resendBtn = (!done && unitFillMode === "link" && unitLinkSent && !u.minorOnly)
      ? `<button class="btn ghost" type="button" style="font-size:11px;padding:2px 8px;flex-shrink:0" onclick="qSendLinkToTraveller('${fid}')">&#x21A9; Resend</button>`
      : "";

    // Mini 3-step stepper
    const _stepStates = { "not-started":["idle","idle","idle"], "link-sent":["active","idle","idle"], "in-progress":["active","idle","idle"], "submitted":["done","done",applicationData.stepStatus.documentsCompleted?"done":"active"], "docs-pending":["done","done","active"] }[status];
    const _stepLabels = { "not-started":["Fill","Submit","Docs"], "link-sent":["Waiting","Submit","Docs"], "in-progress":["Filling","Submit","Docs"], "submitted":["Filled","Submitted",applicationData.stepStatus.documentsCompleted?"Done":"Docs due"], "docs-pending":["Filled","Submitted","Docs due"] }[status];
    const _sdot = (st) => { const bg=st==="done"?"var(--teal)":st==="active"?accentColor:"#e2e8f0"; const clr=st!=="idle"?"#fff":"var(--muted)"; const ico=st==="done"?"&#x2713;":"&middot;"; return `<span style="width:18px;height:18px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;font-size:9px;font-weight:700;background:${bg};color:${clr};flex-shrink:0">${ico}</span>`; };
    const _slbl = (st, lbl) => { const clr=st==="done"?"var(--teal)":st==="active"?accentColor:"var(--muted)"; const fw=st!=="idle"?"font-weight:600;":""; return `<span style="font-size:10px;color:${clr};${fw}">${lbl}</span>`; };
    const _sline = (filled) => `<span style="flex:1;height:1.5px;background:${filled?"var(--teal)":"var(--line)"};min-width:10px;margin-bottom:9px;align-self:center"></span>`;
    const stepperHTML = `<div style="display:flex;align-items:flex-end;gap:4px;margin-top:10px"><span style="display:inline-flex;flex-direction:column;align-items:center;gap:3px">${_sdot(_stepStates[0])}${_slbl(_stepStates[0],_stepLabels[0])}</span>${_sline(_stepStates[0]==="done")}<span style="display:inline-flex;flex-direction:column;align-items:center;gap:3px">${_sdot(_stepStates[1])}${_slbl(_stepStates[1],_stepLabels[1])}</span>${_sline(_stepStates[1]==="done")}<span style="display:inline-flex;flex-direction:column;align-items:center;gap:3px">${_sdot(_stepStates[2])}${_slbl(_stepStates[2],_stepLabels[2])}</span></div>`;

    // Per-traveller submission map (keyed by traveller index within this unit)
    const _submittedTravMap = ((applicationData.questionnaire.submittedTravellers || {})[u.familyId]) || {};

    // Per-traveller action rows — each traveller gets their own status / action buttons
    const _unitMembers = u.travellers;
    const travRows = (!u.minorOnly)
      ? `<div style="display:flex;flex-direction:column;gap:6px;margin-top:10px">
          ${_unitMembers.map((t, travIdx) => {
            const tName = escapeHtml(`${t.firstName||""} ${t.lastName||""}`.trim() || "Traveller");
            const _tRel = t.relationship || t.type || "";
            const tType = escapeHtml(["Additional Traveller", "Co-Traveller", "additional traveller"].includes(_tRel) ? "" : _tRel);
            const tLinkSent = !!t.qLinkSent;
            const isAdult = isAdultTraveller(t);
            const isTravDone = !!_submittedTravMap[travIdx];
            const fillLabel = isAdult ? "&#x270F;&#xFE0F; I fill it" : "&#x270F;&#xFE0F; Fill on behalf of child";
            const sendBtn = (!isTravDone && isAdult)
              ? `<button class="btn ghost" type="button" style="font-size:12px;padding:3px 10px;white-space:nowrap"
                   onclick="qSendLinkToTraveller('${fid}','${escapeHtml(t.id || "")}',${travIdx})"
                 >${tLinkSent ? "&#x21A9; Resend link" : "&#x1F517; Send link to traveller"}</button>`
              : "";
            const actionArea = isTravDone
              ? `<span style="display:inline-flex;align-items:center;gap:5px;font-size:12px;font-weight:600;color:#059669;padding:3px 10px;background:#ecfdf5;border:1px solid #6ee7b7;border-radius:99px">&#x2713; Submitted</span>`
              : `<div style="display:flex;gap:6px;flex-shrink:0;flex-wrap:wrap;justify-content:flex-end">
                  <button class="btn primary" type="button" style="font-size:12px;padding:3px 10px;white-space:nowrap"
                    onclick="qSetUnitFillMode('${fid}','owner');qStartTraveller(${u.index},${travIdx})"
                  >${fillLabel}</button>
                  ${sendBtn}
                </div>`;
            return `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 12px;background:#f8fafc;border:1px solid var(--line);border-radius:8px">
              <div style="min-width:0;flex:1">
                <span style="font-weight:600;font-size:13px;color:var(--navy)">${tName}</span>
                ${tType ? `<span style="font-size:11px;color:var(--muted);margin-left:6px">${tType}</span>` : ""}
              </div>
              ${actionArea}
            </div>`;
          }).join("")}
        </div>`
      : "";

    // Link section — shown below traveller rows when a link has been generated/sent
    let linkSection = "";
    if (!u.minorOnly && !done && unitFillMode === "link") {
      if (!unitToken) {
        // Token is generated immediately by qSendLinkToTraveller — this state is transient
        linkSection = "";
      } else if (!unitLinkSent) {
        const linkUrl = escapeHtml(qBuildLink(unitToken, linkTrav));
        const tEmail = escapeHtml(linkTrav?.email || "");
        linkSection = `
          <div style="margin-top:10px;padding:12px 14px;background:#f8fafc;border:1.5px dashed #60a5fa;border-radius:8px">
            <div style="font-size:13px;font-weight:600;margin-bottom:6px;color:#1e40af">&#x1F517; Private link ready — share it with the traveller</div>
            <div style="font-family:monospace;font-size:11px;background:#fff;border:1px solid var(--line);border-radius:6px;padding:8px 10px;word-break:break-all;color:var(--navy);margin-bottom:10px">${linkUrl}</div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
              ${tEmail ? `<button class="btn primary" type="button" style="font-size:13px" onclick="qEmailLink('${fid}')">&#x2709;&#xFE0F; Send email to traveller</button>` : ""}
              <button class="btn${tEmail ? " ghost" : " primary"}" type="button" style="font-size:13px" onclick="qCopyLink('${fid}')">
                &#x1F4CB; Copy link
              </button>
              <button class="btn ghost" type="button" style="font-size:12px" onclick="qResetLink('${fid}')">
                &#x21BA; Regenerate
              </button>
            </div>
            ${tEmail ? `<div style="font-size:11px;color:var(--muted);margin-top:8px">Will send to: <strong>${tEmail}</strong></div>` : `<div style="font-size:11px;color:var(--muted);margin-top:8px">Copy and send this link via WhatsApp, email, or SMS.</div>`}
          </div>`;
      } else {
        const linkUrl = escapeHtml(qBuildLink(unitToken, linkTrav));
        const tEmail = escapeHtml(linkTrav?.email || "");
        linkSection = `
          <div style="margin-top:10px;padding:12px 14px;background:#fffbeb;border:1.5px solid #fde68a;border-radius:8px">
            <div style="font-size:13px;font-weight:600;margin-bottom:4px;color:#92400e">&#x23F3; Waiting for traveller to complete their questionnaire</div>
            <div style="font-family:monospace;font-size:11px;background:#fff;border:1px solid var(--line);border-radius:6px;padding:7px 10px;word-break:break-all;color:var(--muted);margin:8px 0">${linkUrl}</div>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              ${tEmail ? `<button class="btn ghost" type="button" style="font-size:12px" onclick="qEmailLink('${fid}')">&#x2709;&#xFE0F; Resend email</button>` : ""}
              <button class="btn ghost" type="button" style="font-size:12px" onclick="qCopyLink('${fid}')">
                &#x1F4CB; Copy link again
              </button>
              <button class="btn ghost" type="button" style="font-size:12px;color:var(--red)" onclick="qResetLink('${fid}')">
                &#x21BA; Reset &amp; regenerate
              </button>
            </div>
          </div>`;
      }
    }

    const fillModeSection = u.minorOnly
      ? (done ? "" : `
          <div style="margin-top:8px">
            <div style="font-size:12px;color:var(--muted);margin-bottom:6px">&#x1F9D2; Guardian / parent fills on behalf of the minor</div>
            <button class="btn primary" type="button" style="font-size:12px;padding:3px 10px"
              onclick="qSetUnitFillMode('${fid}','owner');qStartUnit(${u.index})"
            >&#x270F;&#xFE0F; Fill on behalf of minor</button>
          </div>`)
      : travRows + linkSection;

    // "View answers" is gated by the traveller's consent (unitHasConsent), for any family
    const viewAnswersBtn = done
      ? (unitHasConsent(u.familyId)
        ? `<button class="btn ghost" type="button" style="font-size:11px;padding:2px 8px;flex-shrink:0;white-space:nowrap" onclick="qViewAnswers('${fid}')">View answers</button>`
        : `<span style="font-size:11px;padding:2px 8px;color:var(--muted);flex-shrink:0;white-space:nowrap;cursor:default" title="Traveller has not consented to data sharing">&#x1F512; Consent pending</span>`)
      : "";

    const avatarBg = done ? "var(--teal)" : status==="in-progress" ? "#3b82f6" : status==="link-sent" ? "#f59e0b" : "#e2e8f0";
    const avatarClr = status==="not-started" ? "var(--navy)" : "#fff";

    return `
      <div style="border:1.5px solid var(--line);border-left:3px solid ${accentColor};border-radius:var(--radius);overflow:hidden;margin-bottom:10px;${rowBg}">
        <div style="padding:14px 16px;min-width:0">
          <div style="display:flex;align-items:flex-start;gap:12px">
            <div style="width:36px;height:36px;border-radius:50%;background:${avatarBg};color:${avatarClr};display:flex;align-items:center;justify-content:center;font-size:14px;font-weight:800;flex-shrink:0">${escapeHtml((u.label[0] || "Q").toUpperCase())}</div>
            <div style="flex:1;min-width:0">
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                <span style="font-weight:700;font-size:14px;color:var(--navy)">${escapeHtml(u.label)}</span>
                ${statusPill}
                ${resendBtn}
                ${viewAnswersBtn}
              </div>
              <div style="font-size:12px;color:var(--muted);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(memberNames) || "—"}${urgencyText ? ` &middot; ${urgencyText}` : ""}</div>
              ${stepperHTML}
            </div>
          </div>
          ${fillModeSection}
        </div>
      </div>`;
  }).join("");

  // Collect individually pending travellers across all units
  const _pendingTravellers = [];
  if (!allDone) {
    units.forEach(u => {
      const _stMap = ((applicationData.questionnaire.submittedTravellers || {})[u.familyId]) || {};
      u.travellers.forEach((t, idx) => {
        if (!_stMap[idx] && !qState.unitCompletions[u.familyId]) {
          _pendingTravellers.push(`${t.firstName || ""} ${t.lastName || ""}`.trim() || u.label);
        }
      });
    });
  }
  let blockerBar = "";
  if (!allDone && _pendingTravellers.length > 0) {
    const names = _pendingTravellers.slice(0, 2).filter(Boolean);
    const rest = _pendingTravellers.length > 2 ? ` and ${_pendingTravellers.length - 2} more` : "";
    const nameStr = names.join(", ") + rest;
    blockerBar = `<div style="background:#fffbeb;border:1px solid #fde68a;border-radius:var(--radius);padding:10px 14px;margin-bottom:14px;display:flex;align-items:center;gap:10px">
      <span style="font-size:18px;flex-shrink:0">&#x26A0;&#xFE0F;</span>
      <div style="flex:1;min-width:0">
        <div style="font-size:13px;font-weight:700;color:#92400e">${_pendingTravellers.length === 1 ? "1 traveller is" : _pendingTravellers.length + " travellers are"} holding up the application</div>
        <div style="font-size:12px;color:#b45309;margin-top:2px">${escapeHtml(nameStr)} ${_pendingTravellers.length === 1 ? "hasn't" : "haven't"} submitted yet</div>
      </div>
    </div>`;
  }

  const progressBar = units.length > 1 ? `
    <div style="display:flex;align-items:center;gap:10px;margin-bottom:18px">
      <div style="flex:1;height:6px;background:var(--line);border-radius:3px;overflow:hidden">
        <div style="height:100%;width:${Math.round((doneCount / units.length) * 100)}%;background:var(--teal);border-radius:3px;transition:width .3s"></div>
      </div>
      <span style="font-size:12px;color:var(--muted);white-space:nowrap;flex-shrink:0">${doneCount} of ${units.length} completed</span>
    </div>` : "";

  const isFullyLocked = allDone && applicationData.stepStatus.questionnaireCompleted;
  const recordId = isFullyLocked ? String(applicationData.questionnaire.creatorRecordId || "").trim() : "";
  const lockedNotice = isFullyLocked ? `
    <div class="notice teal" style="margin-bottom:14px">
      <strong>&#x2713; Questionnaire submitted</strong>
      <span>All answers have been received and are now locked.${recordId ? ` Reference: ${escapeHtml(recordId)}.` : ""} Contact your case officer to make corrections.</span>
    </div>` : "";

  return `
    <section class="wizard-panel">
      <div class="panel-head">
        <div>
          <h3>Visa Questionnaire</h3>
          <p>${isFullyLocked
            ? "All questionnaires have been submitted."
            : units.length === 1
              ? "Complete the questionnaire for this application."
              : `Fill in the questionnaire for each group below. You can do them in any order.`}</p>
        </div>
        ${isFullyLocked
          ? `<div style="display:flex;align-items:center;gap:10px"><button class="btn ghost" type="button" style="padding:6px 14px;font-size:13px" onclick="qViewCommon()">View case details</button><span class="badge done">Submitted</span></div>`
          : `<button class="btn ghost" type="button" style="padding:6px 14px;font-size:13px" onclick="qGoToCommon()">&#x2190; Case details</button>`}
      </div>
      <div class="panel-body">
        ${lockedNotice}
        ${blockerBar}
        ${progressBar}
        ${rows}
        ${allDone
          ? `<div style="margin-top:6px">
               <button class="btn primary" type="button" data-step-nav="3">
                 Continue to Document Checklist &#x2192;
               </button>
             </div>`
          : ""}
      </div>
    </section>`;
}

    // readOnlyCountryList — used by renderQuestionnaireHTML for the applying-for
    // countries display. Copied VERBATIM from the field builders (source 13858-13871).
    function readOnlyCountryList(label, countries) {
      const selected = (countries || []).map(c => String(c || "").trim()).filter(Boolean);
      const tagsHtml = selected.length
        ? selected.map(c => `<span class="cms-tag">${escapeHtml(c)}</span>`).join("")
        : `<span class="cms-placeholder">No country selected</span>`;

      return `<div class="field full" data-field="questionnaire.applyingCountries">
        <label>${escapeHtml(label)}</label>
        <div class="cms-wrap">
          <div class="cms-trigger readonly" aria-disabled="true">${tagsHtml}</div>
        </div>
        <small class="error"></small>
      </div>`;
    }

    // ── isQuestionnaireChild (source 2936-2965) ──
    function isQuestionnaireChild(traveller) {
  const type = String(traveller?.type || "").trim().toLowerCase();
  const relationship = String(traveller?.relationship || "").trim().toLowerCase();

  if (
    type === "child" ||
    type === "dependent child" ||
    relationship === "child" ||
    relationship === "son" ||
    relationship === "daughter"
  ) {
    return true;
  }

  if (type === "spouse" || type === "primary applicant") {
    return false;
  }

  if (!traveller?.dob) return false;

  const birthDate = new Date(traveller.dob);
  if (Number.isNaN(birthDate.getTime())) return false;

  const age = Math.floor(
    (Date.now() - birthDate.getTime()) /
    (365.25 * 24 * 60 * 60 * 1000)
  );

  return age < 18;
}

// ── Part A: Common questions (answered once per case) ─────────────────────
function renderCommonQuestionnaireHTML() {
  const c = applicationData.questionnaire.common || {};
  const deal = applicationData.deal;
  const customer = applicationData.customer;
  const isCorporate = String(deal.applicationType || "").toLowerCase() === "corporate";

  const bookingTypeLabel = {
    individual: "Individual",
    family: "Family",
    friends: "Friends / Group",
    corporate: "Corporate",
  }[String(deal.applicationType || "").toLowerCase()] || (deal.applicationType || "—");

  const payerLabel = {
    primary: "Primary applicant (I'll pay)",
    "someone-else": "Someone else pays",
    "per-group": "Each group pays separately",
  }[deal.payerMode || "primary"] || deal.payerMode || "—";

  const services = (deal.serviceBasket || []).map((s) => escapeHtml(s.name || "")).filter(Boolean);
  const servicesHtml = services.length
    ? services.map((s) => `<span class="cms-tag">${s}</span>`).join("")
    : `<span style="color:var(--muted)">—</span>`;

  const fullName = `${customer.firstName || ""} ${customer.lastName || ""}`.trim() || "—";
  const destination = deal.destination || "—";
  const dateFrom = deal.travelDateFrom ? deal.travelDateFrom : "";
  const dateTo = deal.travelDateTo ? deal.travelDateTo : "";
  const travelDatesDisplay = dateFrom || dateTo
    ? `${dateFrom || "??"} → ${dateTo || "??"}`
    : "—";

  const corporateSection = isCorporate ? `
    <div class="q-blk">
      <div class="q-lbl">Company details <span class="q-req">Required</span></div>
      <div class="q-field-row">
        <div class="q-field">
          <label>Company name</label>
          <input type="text" placeholder="e.g. Acme Pvt Ltd"
            value="${escapeHtml(c.companyName || "")}"
            oninput="qSetCommonField('companyName',this.value)">
        </div>
        <div class="q-field">
          <label>GST / Registration number</label>
          <input type="text" placeholder="e.g. 27AAPFU0939F1ZV"
            value="${escapeHtml(c.gstNumber || "")}"
            oninput="qSetCommonField('gstNumber',this.value)">
        </div>
      </div>
    </div>` : "";

  return `
    <section class="wizard-panel">
      <div class="panel-head">
        <div>
          <h3>Case Questionnaire</h3>
          <p>Part A &mdash; Common details for this application (filled once).</p>
        </div>
        <span class="badge">Step 1 of 2</span>
      </div>
      <div class="panel-body">
        <div class="qn qn-blue">&#x1F4CB;
          These details apply to the whole case. Your information has been pre-filled
          from Step 1 &mdash; verify and complete any remaining fields, then continue
          to the individual questionnaires.
        </div>

        <div class="q-sec-card" style="margin-bottom:16px">
          <div class="q-sec-hd"><div class="q-sec-hd-row">
            <div class="q-sec-icon qsi-blue">&#x1F5C2;&#xFE0F;</div>
            <div class="q-sec-info">
              <div class="q-sec-title">Booking &amp; Your Details</div>
              <div class="q-sec-sub">Pre-filled from your application — read only</div>
            </div>
          </div></div>
          <div class="q-sec-body">
            <div class="q-blk" style="margin-bottom:0;border:none">
              <div class="q-field-row">
                <div class="q-field">
                  <label>Booking type</label>
                  <input type="text" value="${escapeHtml(bookingTypeLabel)}" readonly>
                </div>
                <div class="q-field">
                  <label>Full name</label>
                  <input type="text" value="${escapeHtml(fullName)}" readonly>
                </div>
              </div>
              <div class="q-field-row">
                <div class="q-field">
                  <label>Email address</label>
                  <input type="email" value="${escapeHtml(customer.email || "")}" readonly>
                </div>
                <div class="q-field">
                  <label>Mobile number</label>
                  <input type="tel" value="${escapeHtml(customer.mobile || "")}" readonly>
                </div>
              </div>
              <div class="q-field-row">
                <div class="q-field">
                  <label>Applying for country</label>
                  <input type="text" value="${escapeHtml(destination)}" readonly>
                </div>
                <div class="q-field">
                  <label>Approx. travel dates</label>
                  <input type="text" value="${escapeHtml(travelDatesDisplay)}" readonly>
                </div>
              </div>
              <div class="q-blk" style="margin-top:14px;margin-bottom:0;padding-bottom:0;border:none">
                <div class="q-lbl" style="margin-bottom:8px">Services being booked</div>
                <div class="cms-wrap"><div class="cms-trigger readonly" aria-disabled="true">${servicesHtml}</div></div>
              </div>
              <div class="q-field-row" style="margin-top:14px">
                <div class="q-field">
                  <label>Who is paying</label>
                  <input type="text" value="${escapeHtml(payerLabel)}" readonly>
                </div>
              </div>
            </div>
          </div>
        </div>

        ${corporateSection}

        <div class="q-sec-card" style="margin-bottom:16px">
          <div class="q-sec-hd"><div class="q-sec-hd-row">
            <div class="q-sec-icon qsi-blue">&#x1F4AC;</div>
            <div class="q-sec-info">
              <div class="q-sec-title">Additional Information</div>
              <div class="q-sec-sub">Optional note for your consultant</div>
            </div>
          </div></div>
          <div class="q-sec-body">
            <div class="q-blk" style="margin-bottom:0;border:none">
              <div class="q-lbl">Is there anything else you&rsquo;d like your consultant to know?</div>
              <div class="q-field-row single">
                <div class="q-field full">
                  <textarea rows="3" placeholder="Any special circumstances, previous application history, or notes for your consultant…"
                    oninput="qSetCommonField('consultantNotes',this.value)"
                    style="width:100%;resize:vertical">${escapeHtml(c.consultantNotes || "")}</textarea>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div class="q-sec-nav" style="justify-content:flex-end">
          <button class="btn-qnext" onclick="qSubmitCommon()">
            Continue to Individual Questionnaires &#x2192;
          </button>
        </div>
      </div>
    </section>`;
}

let commonSaveTimer = null;
function scheduleCommonSave() {
  clearTimeout(commonSaveTimer);
  commonSaveTimer = setTimeout(function tryNow() {
    const el = document.activeElement;
    // saveDraft re-renders, so wait until the user stops typing in a field.
    if (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) { commonSaveTimer = setTimeout(tryNow, 1500); return; }
    saveDraft(false);
  }, 1500);
}

export function qSetCommonField(field, value) {
  if (!applicationData.questionnaire.common) applicationData.questionnaire.common = {};
  applicationData.questionnaire.common[field] = value;
  markAutoSavePending();
  scheduleCommonSave();
  // No re-render: these are free-text inputs, and rebuilding the page on each
  // keystroke loses focus and jumps the scroll position.
}

export function qSubmitCommon() {
  const c = applicationData.questionnaire.common || {};
  const isCorporate = String(applicationData.deal.applicationType || "").toLowerCase() === "corporate";
  if (isCorporate && !c.companyName) {
    toast("Please enter the company name before continuing.", "error");
    return;
  }
  applicationData.questionnaire.common.submitted = true;
  // Seed per-traveller qFillMode to "owner" if not already set (per-unit toggles in Part B handle overrides)
  (applicationData.deal.travellers || []).forEach((t) => {
    if (!t.qFillMode) t.qFillMode = "owner";
  });
  markAutoSavePending();
  saveDraft(false);
  rerenderQuestionnaire();
}

// Read-only view of the common (Part A) answers, on the same page the customer filled in.
export function qViewCommon() {
  qState.lockedCommon = true;
  qState.lockedView = false;
  rerenderQuestionnaire();
  window.scrollTo(0, 0);
}

export function qExitLockedView() {
  // Drop answers that were only loaded for viewing, so they are never saved into the draft.
  const q0 = applicationData.questionnaire || {};
  (qState.hydratedIds || []).forEach((id) => { ["finance", "history", "ties"].forEach((k) => { if (q0[k]) delete q0[k][id]; }); });
  (qState.hydratedTripKeys || []).forEach((k) => { if (q0.unitShared) delete q0.unitShared[k]; });
  qState.hydratedTripKeys = [];
  qState.hydratedIds = [];
  qState.privateIds = [];
  qState.lockedCommon = false;
  qState.lockedView = false;
  qState.viewMode = "auto";
  rerenderQuestionnaire();
}

export function qGoToCommon() {
  if (applicationData.questionnaire.common) {
    applicationData.questionnaire.common.submitted = false;
  }
  saveDraft(false);
  rerenderQuestionnaire();
}

export function qSetUnitFillMode(familyId, mode) {
  const travellers = applicationData.deal.travellers || [];
  travellers.forEach((t) => {
    if ((t.familyId || "family-1") === familyId) {
      t.qFillMode = mode;
    }
  });
  markAutoSavePending();
  rerenderQuestionnaire();
}

export async function qSendLinkToTraveller(familyId, travellerId, travIdx) {
  const travellers = applicationData.deal.travellers || [];
  const members = travellers.filter((t) => (t.familyId || "family-1") === familyId);
  // Resolve the targeted traveller by id, falling back to position in the family
  // (CRM-loaded travellers can lack an id).
  const hasTarget = !!travellerId || Number.isInteger(travIdx);
  const target = hasTarget
    ? (travellerId ? members.find((t) => t.id === travellerId) : null) || members[travIdx]
    : null;
  if (hasTarget && !target) { toast("Could not find this traveller.", "error"); return; }
  members.forEach((t) => {
    if (!target || t === target) {
      t.qFillMode = "link";
      t.qToken = qGenToken();  // unique per traveller
      t.qLinkSent = false;
      delete t.qCreatorRecordId;
    }
  });
  markAutoSavePending();
  rerenderQuestionnaire();
  // Auto-send email — only to the specific traveller if one was targeted
  if (target) {
    if (target.email) {
      await qEmailLink(familyId, target);
    } else {
      toast("No email on file — copy the link shown below and send it manually.", "info");
    }
  } else {
    const familyMembers = travellers.filter(
      (t) => (t.familyId || "family-1") === familyId
    );
    if (familyMembers.some(t => t.email)) {
      await qEmailLink(familyId);
    }
  }
}

// ── qViewAnswers ───────────────────────────────────────────────────────────
// Shows submitted questionnaire answers in a wide modal.
// Primary source: applicationData.questionnaire (in-memory draft — has ALL answers).
// Fallback: Creator record (external pre-fill submissions where draft has no data).
export async function qViewAnswers(familyId) {
  const dealId = applicationData.deal?.crmDealId || applicationData.deal?.crmId || "";
  const units  = deriveQuestionnaireUnits();
  const unit   = units.find(u => u.familyId === familyId) || units[0];

  const unitTraveller = (applicationData.deal.travellers || []).find(
    t => (t.familyId || "family-1") === familyId
  );
  const unitName = unitTraveller
    ? `${unitTraveller.firstName || ""} ${unitTraveller.lastName || ""}`.trim() || familyId
    : (unit?.label || familyId);

  // Try in-memory draft first — it has all answers for portal-submitted units.
  // The draft only ever holds the portal user's own family, so another family's
  // answers must come from their Creator record, never from the draft.
  const qHtml = unit && familyId === getPortalUserFamilyId() ? buildAnswersHtmlFromQState(unit, unitName) : null;
  // A completed questionnaire always opens the full read-only pages, even when this draft holds no
  // answers of its own (everyone filled in through emailed links): they are loaded from the
  // Creator records by qHydrateLinkSubmitted below.
  const openFullView = Boolean(unit && applicationData.stepStatus.questionnaireCompleted && dealId);
  if (qHtml || openFullView) {
    if (applicationData.stepStatus.questionnaireCompleted) {
      await qHydrateLinkSubmitted(unit, dealId);
      const idx = Math.max(0, units.indexOf(unit));
      qState.lockedCommon = false;
      qState.lockedView = true;
      qState.viewMode = "form";
      qActivateShared(units, idx, 0, true);
      qState.activeUnitIndex = idx;
      qState.activeTravellerIndex = 0;
      qState.currentSection = 0;
      qState.completedSections = qQuestionnaireSectionOrder();
      rerenderQuestionnaire();
      window.scrollTo(0, 0);
      return;
    }
    openWideModal(`Questionnaire — ${escapeHtml(unitName)}`, qHtml);
    return;
  }

  // Fall back to Creator record (external pre-fill submissions)
  if (!dealId) { toast("Could not find deal ID.", "error"); return; }
  showLoader("Loading answers…");
  let record = null;
  try { record = await fetchQCreatorRecord(dealId, familyId); } catch (_) {}
  hideLoader();

  if (!record) {
    openWideModal("Questionnaire Answers", `<p style="color:var(--muted);margin:0">No questionnaire record found for <strong>${escapeHtml(unitName)}</strong>.</p>`);
    return;
  }
  openWideModal(`Questionnaire — ${escapeHtml(unitName)}`, buildAnswersHtmlFromRecord(record, unitName));
}

// Travellers who filled their questionnaire through an emailed link have no answers in this
// draft; their answers only exist in their own Creator record. Load them for the locked view
// (not saved), or mark the traveller as private when the record cannot be read here.
async function qHydrateLinkSubmitted(unit, dealId) {
  const q = applicationData.questionnaire;
  qState.hydratedIds = [];
  qState.hydratedTripKeys = [];
  qState.privateIds = [];
  for (const t of (unit?.travellers || [])) {
    if (isQuestionnaireChild(t)) continue;
    const has = (k) => q[k] && q[k][t.id] && Object.keys(q[k][t.id]).length > 0;
    // A traveller who filled in through their own link always has the Creator record as the source of
    // truth, so it is re-read every time (the draft may hold an out-of-date copy of it).
    const linkFilled = t.qFillMode === "link" && !!t.qToken;
    if (!linkFilled && (has("finance") || has("history"))) continue;
    const first = String(t.firstName || "").trim().toLowerCase();
    let rec = null;
    // Match by the traveller's own ids (never by name): the server files each consented record
    // under its Family_Group (the traveller id for link submissions), and the link also stores
    // the traveller's CRM id on the record as Primary_Traveller_ID.
    const serverRecs = window.__winnyServerQRecords || {};
    const nm = (x) => String(x || "").trim().toLowerCase();
    if (serverRecs[t.id] && typeof serverRecs[t.id] === "object") rec = serverRecs[t.id];
    if (!rec && t.crmId) {
      const sameCrm = Object.values(serverRecs).filter(r => r && typeof r === "object" && nm(r.Primary_Traveller_ID) === nm(t.crmId));
      rec = sameCrm.sort((x, y) => String(y.Added_Time || "").localeCompare(String(x.Added_Time || "")))[0] || null;
    }
    const _src = rec ? "server" : "";
    if (!rec) { try { rec = await fetchQCreatorRecord(dealId, t.id); } catch (_) {} }
    console.log("[Winny] link answers for", t.firstName, "| source:", _src || (rec ? "report query" : "none"), "| record id:", rec && rec.ID, "| sponsor occupation:", rec && JSON.stringify(rec.What_is_your_financial_sponsor_s_current_occupation), "| fields:", rec ? Object.keys(rec).length : 0);
    const nameOk = rec && first && String(rec.Client_Name || "").toLowerCase().includes(first);
    if (rec && nameOk) {
      const a = qRecordToTravellerAnswers(rec);
      if (!q.finance) q.finance = {};
      if (!q.history) q.history = {};
      if (!q.ties) q.ties = {};
      q.finance[t.id] = a.finance; q.history[t.id] = a.history; q.ties[t.id] = a.ties;
      qState.hydratedIds.push(t.id);
      const tIdx = (unit.travellers || []).indexOf(t);
      const tKey = qSharedKeyFor(unit, tIdx);
      // The first traveller of another family (not the portal user's) also needs their trip answers
      // loaded: the flat draft fields only ever hold the portal user's own family.
      const otherFamilyFirst = tIdx === 0 && unit.familyId !== getPortalUserFamilyId();
      if ((tIdx > 0 && tKey !== unit.familyId) || otherFamilyFirst) {
        if (!q.unitShared) q.unitShared = {};
        if (!q.unitShared[tKey] || linkFilled) { q.unitShared[tKey] = qRecordToTripAnswers(rec); qState.hydratedTripKeys.push(tKey); }
      }
    } else {
      qState.privateIds.push(t.id);
    }
  }
}

// ── buildAnswersHtmlFromQState ─────────────────────────────────────────────
// Renders questionnaire answers from the in-memory applicationData.questionnaire
// state — the same source saveQuestionnaire() uses, so it has ALL filled fields.
function buildAnswersHtmlFromQState(unit, unitName) {
  const q    = applicationData.questionnaire || {};
  const primary = unit.travellers.find(t => t.type === "Primary Applicant") || unit.travellers[0];
  if (!primary) return null;

  const tId   = primary.id;
  const fin   = (q.finance || {})[tId] || {};
  const hist  = (q.history || {})[tId] || {};
  const ties  = (q.ties    || {})[tId] || {};
  const tFinM = fin.multiAnswers  || {};
  const tTiesM = ties.multiAnswers || {};

  // Require at least some questionnaire data before trusting the draft
  const hasDraftData = Array.isArray(q.purpose) && q.purpose.length > 0;
  if (!hasDraftData) return null;

  // ── Value maps (mirrors api/questionnaire.js) ───────────────────────────
  const purposeMap = {
    "family":"To meet Family Member / Relative", "family-func":"To attend family function",
    "tourism":"Tourism (customized itinerary)", "tourism-group":"Tourism (Group itinerary)",
    "business":"Business visit (Conference/Seminar/Meeting/Exhibition/Trade Fair/Site Visits/Receiving Training)",
    "friend":"To meet Friend", "convocation":"To attend convocation",
    "transit":"Transit", "medical":"Medical Treatment", "other":"Other (Please Specify)"
  };
  const functionTypeMap = { wedding:"Wedding", engagement:"Engagement", reception:"Reception", anniversary:"Anniversary", birthday:"Birthday", housewarming:"Housewarming" };
  const maritalStatusMap = { single:"Single (Never Married)", married:"Married", divorced:"Divorced", widowed:"Widowed", separated:"Separated" };
  const inviterMap = {
    father:"Father", mother:"Mother", brother:"Brother", sister:"Sister",
    son:"Son", daughter:"Daughter", uncle:"Uncle", aunt:"Aunt", cousin:"Cousin",
    grandson:"Grandson", granddaughter:"Granddaughter", husband:"Husband", wife:"Wife", grandparents:"Grandparents"
  };
  const inviterRelationMap = { direct:"Directly related to me", spouse:"Related to my spouse" };
  const inviterStatusMap  = { citizen:"Citizen", pr:"Permanent Resident", work:"Work Visa Holder", student:"Student Visa Holder", dependent:"Dependent Visa Holder" };
  const inviterOccupMap   = { employed:"Employed (Job)", business:"Business Owner / Self-Employed" };
  const fundingMap = { self:"Self-funded", inviter:"My inviter will fund", sponsor:"Sponsor / Third party will pay" };
  const sponsorMap = {
    parent:"Parent (Father / Mother)", spouse:"Spouse (Husband / Wife)", sibling:"Sibling (Brother / Sister)",
    extended:"Extended Relative (Uncle, Aunt, Cousin)", employer:"Current Employer", event:"Event Organizers"
  };
  const sponsorOccupMap = { employed:"Employed (Job)", business:"Business Owner / Self-Employed", retired:"Retired", homemaker:"Homemaker", other:"Other" };
  const fundsRangeMap = { "4-7l":"4–7 Lakh INR", "7-10l":"7–10 Lakh INR", "10-15l":"10–15 Lakh INR", "15-20l":"15–20 Lakh INR", "20l-plus":"20 Lakh+ INR" };
  const occMapPrimary = {
    "occ-employed":"Employed (Job)", "occ-freelancer":"Self-Employed (Freelancer)", "occ-business":"Business Owner",
    "occ-homemaker":"Homemaker", "occ-pensioner":"Retired with Pension", "occ-retired-nopension":"Retired without Pension",
    "occ-student":"Student", "occ-unemployed":"Unemployed", "occ-other":"Other — Please Specify"
  };
  const itrMap = { yes:"Yes", no:"No", notsure:"Not sure", nofile:"I do not file ITR" };
  const bizTypeMap = { sole:"Sole Proprietorship", partnership:"Partnership", pvtltd:"Private Limited (Pvt Ltd)", publtd:"Public Limited (Ltd)", llp:"Limited Liability Partnership (LLP)", other:"Other" };
  const assetMap = {
    "asset-house":"House", "asset-shop":"Shop", "asset-office":"Office", "asset-building":"Building",
    "asset-flat":"Apartment", "asset-factory":"Factory", "asset-shed":"Shed", "asset-warehouse":"Warehouse",
    "asset-plot":"Plot", "asset-land":"Land", "asset-none":"None", "asset-other":"Other"
  };
  const investMap = {
    "inv-stocks":"Stock Market", "inv-bank":"Bank Savings", "inv-fd":"FD (Fixed Deposits)", "inv-mf":"Mutual Funds",
    "inv-ppf":"PPF", "inv-epf":"EPF", "inv-bonds":"Bonds", "inv-gold":"Gold",
    "inv-postal":"Postal Certificate/Savings", "inv-none":"None", "inv-other":"Other"
  };
  const tiesMap = {
    "housing":"Position in Housing Society (Chairman/Secretary)",
    "social":"Holding position in social community (Samaj, Group etc.)",
    "bizassoc":"Holding position in business or trade association",
    "coop":"Holding position in Credit or Co-operative Society",
    "vol":"Voluntary position in Hospital, Educational Institute, NGO",
    "religious":"Holding position in religious group, trust or temple",
    "service":"Holding position in service club (Lions Club, Jaycees, Rotary etc.)",
    "member":"Active membership in any of the above",
    "none":"I don't have any position or membership"
  };

  const mapKeys = (keys, map) => (Array.isArray(keys) ? keys : []).map(k => map[k]).filter(Boolean).join(", ");
  const mapMultiAnswers = (m, map) => Object.entries(map).filter(([k]) => Boolean((m || {})[k])).map(([,v]) => v).join(", ");
  const yn = v => v === "yes" ? "Yes" : v === "no" ? "No" : "";

  // Derived values
  const purposeKeys    = Array.isArray(q.purpose) ? q.purpose : [];
  const hasFamilyPurp  = purposeKeys.includes("family");
  const hasInviterPurp = purposeKeys.some(p => ["family","friend","family-func","convocation"].includes(p));
  const fundingKeys    = Array.isArray(fin.funding) ? fin.funding : (fin.funding ? [fin.funding] : []);
  const hasSponsor     = fundingKeys.includes("sponsor");
  const isBusinessOwner = Boolean(tFinM["occ-business"]);
  const isEmployedReview = Boolean(tFinM["occ-employed"]);
  const isFreelancerReview = Boolean(tFinM["occ-freelancer"]);
  const isStudentReview = Boolean(tFinM["occ-student"]);
  const isUnemployedReview = Boolean(tFinM["occ-unemployed"]);
  const isPensionerReview = Boolean(tFinM["occ-pensioner"]) || Boolean(tFinM["occ-retired-nopension"]);
  const needsItr       = ["occ-employed","occ-freelancer","occ-pensioner","occ-business"].some(k => Boolean(tFinM[k]));
  const countries      = (q.applyingCountries || "").split(",").map(s => s.trim()).filter(Boolean).join(", ");

  // Travel dates
  const travelDatesObj = q.travelDates || {};
  const allEntries = Object.values(travelDatesObj).filter(d => d && d.entry);
  const firstEntry = allEntries[0]?.entry || "";
  const lastExit   = allEntries[allEntries.length - 1]?.exit || "";
  const travelDates = firstEntry && lastExit ? `${firstEntry} → ${lastExit}`
                    : firstEntry ? firstEntry : "";

  // ── Shared section/row helpers ──────────────────────────────────────────
  const row = (question, answer) => {
    if (!answer) return "";
    return `<div style="padding:10px 0;border-bottom:1px solid var(--line)">
      <div style="font-size:12px;color:var(--muted);margin-bottom:3px">${escapeHtml(question)}</div>
      <div style="font-size:14px;color:var(--navy)">${escapeHtml(String(answer))}</div>
    </div>`;
  };
  const section = (icon, title, color, rows) => {
    const body = Array.isArray(rows) ? rows.join("") : rows;
    if (!body) return "";
    return `<div style="border:1.5px solid var(--line);border-radius:var(--radius);overflow:hidden;margin-bottom:14px">
      <div style="background:${color};padding:8px 14px;display:flex;align-items:center;gap:8px">
        <span style="font-size:16px">${icon}</span>
        <span style="font-weight:700;font-size:13px;color:var(--navy)">${escapeHtml(title)}</span>
      </div>
      <div style="padding:0 14px">${body}</div>
    </div>`;
  };

  // Companion count
  const companions = unit.travellers.filter(t => t.id !== primary.id);
  const companionNames = companions.map(t => `${t.firstName || ""} ${t.lastName || ""}`.trim()).filter(Boolean);

  // Planned route in travel order: India → each country (dates, days) → India.
  const routeStops = Object.entries(travelDatesObj)
    .filter(([c, d]) => d && d.entry && (unit.travellers || []).some(t => (t.countries || []).includes(c)))
    .map(([c, d]) => {
      const inT = Date.parse(d.entry + "T00:00:00"), outT = Date.parse((d.exit || "") + "T00:00:00");
      const days = !Number.isNaN(inT) && !Number.isNaN(outT) && outT >= inT ? Math.round((outT - inT) / 86400000) + 1 : null;
      return { c, d, inT, days };
    })
    .sort((a, b) => (Number.isNaN(a.inT) - Number.isNaN(b.inT)) || (a.inT - b.inT));
  const plannedRoute = routeStops.length
    ? ["India", ...routeStops.map(s => s.c + " (" + s.d.entry + (s.d.exit ? " – " + s.d.exit : "") + (s.days ? ", " + s.days + (s.days === 1 ? " day" : " days") : "") + ")"), "India"].join(" → ")
    : "";

  const s1 = section("✈️", "Trip Details", "#f0fdf4", [
    row("Applying for (country / visa)", countries),
    row("Planned route", plannedRoute),
    row("Purpose of visit", mapKeys(purposeKeys, purposeMap)),
    row("Exact purpose / description", purposeKeys.includes("other") ? (q.purposeOther || "") : ""),
    row("Pre-planned itinerary?", q.arrangements === "yes" ? "Yes" : q.arrangements === "no" ? "No" : ""),
    row("Approximate travel dates", travelDates),
    row("Marital status", maritalStatusMap[q.maritalStatus] || ""),
    row("Travelling with", companionNames.length ? companionNames.join(", ") : ""),
  ]);

  const s2 = section("👤", "Inviter / Host Details", "#eff6ff", [
    row("Who is inviting you?", hasFamilyPurp ? mapKeys(q.inviter, inviterMap) : ""),
    row("Inviter related via", hasFamilyPurp ? (inviterRelationMap[q.inviterRelation] || "") : ""),
    row("Type of function / event", purposeKeys.includes("family-func") ? (functionTypeMap[q.functionType] || "") : ""),
    row("Inviter's immigration status", hasInviterPurp ? (inviterStatusMap[q.inviterStatus] || "") : ""),
    row("Inviter's current occupation", hasInviterPurp ? (inviterOccupMap[q.inviterOccup] || "") : ""),
    row("Invitation letter available?", hasInviterPurp ? yn(q.invitationLetter) : ""),
  ]);

  const s3 = section("💰", "Finances", "#fefce8", [
    row("How will you fund the trip?", mapKeys(fundingKeys, fundingMap)),
    row("Financial sponsor", hasSponsor ? (sponsorMap[fin.sponsorType] || "") : ""),
    row("Sponsor's occupation", hasSponsor ? qSponsorOccupSelected(fin).map(k => sponsorOccupMap[k] || k).join(", ") : ""),
    row("Liquid funds available", fundsRangeMap[fin.fundsRange] || ""),
  ]);

  const s4 = section("💼", "Occupation & Assets", "#faf5ff", [
    row("Current occupation", mapMultiAnswers(tFinM, occMapPrimary)),
    row("ITRs reflect occupation?", needsItr ? (itrMap[fin.itr] || "") : ""),
    row("Business type", isBusinessOwner ? (bizTypeMap[fin.bizType] || "") : ""),
    row("Organisation name", isBusinessOwner ? (fin.bizOrgName || "") : ""),
    row("Industry / Sector", isBusinessOwner ? (fin.bizIndustry || "") : ""),
    row("Position / Role", isBusinessOwner ? (fin.bizPosition || "") : ""),
    row("Employer", isEmployedReview ? (fin.empOrg || "") : ""),
    row("Job title", isEmployedReview ? (fin.empTitle || "") : ""),
    row("Industry / Sector", isEmployedReview ? (fin.empIndustry || "") : ""),
    row("Employment start date", isEmployedReview ? (fin.empStartDate || "") : ""),
    row("Employer city", isEmployedReview ? (fin.empCity || "") : ""),
    row("Employer country", isEmployedReview ? (fin.empCountry || "") : ""),
    row("Annual salary gross (INR)", isEmployedReview ? (fin.empSalaryGross ? String(fin.empSalaryGross) : "") : ""),
    row("Job description", isEmployedReview ? (fin.empJobDesc || "") : ""),
    row("Freelance description", isFreelancerReview ? (fin.freelanceDesc || "") : ""),
    row("Institution / College", isStudentReview ? (fin.studentInst || "") : ""),
    row("Last employment", isUnemployedReview ? (fin.unempLastJob || "") : ""),
    row("Reason for unemployment", isUnemployedReview ? (fin.unempReason || "") : ""),
    row("Annual income (INR)", isUnemployedReview ? (fin.unempIncome ? String(fin.unempIncome) : "") : ""),
    row("Previous employer", isPensionerReview ? (fin.retiredPrevEmployer || "") : ""),
    row("Last designation", isPensionerReview ? (fin.retiredLastDesig || "") : ""),
    row("Date of retirement", isPensionerReview ? (fin.retiredDate || "") : ""),
    row("Annual pension (INR)", isPensionerReview ? (fin.retiredAnnualPension ? String(fin.retiredAnnualPension) : "") : ""),
    row("Immovable property owned in India", mapMultiAnswers(tFinM, assetMap)),
    row("Liquid investments held", mapMultiAnswers(tFinM, investMap)),
    row("Social / community ties", mapMultiAnswers(tTiesM, tiesMap)),
  ]);

  const s5 = section("🌍", "Travel History & Background", "#fff1f2", [
    row("Visited other countries before?", yn(hist.prevTravel)),
    row("Valid US visa?", yn(hist.usaVisa)),
    row("Previous visa refusals?", yn(hist.refusal)),
    row("Refusal details", hist.refusal === "yes" ? (hist.refusalDetail || "") : ""),
    row("Entry or deportation refusal?", yn(hist.border)),
    row("Border / entry details", hist.border === "yes" ? (hist.borderDetail || "") : ""),
    row("Criminal record?", yn(hist.criminalRecord)),
    row("Criminal record details", hist.criminalRecord === "yes" ? (hist.criminalDetail || "") : ""),
  ]);

  // Per-unit companion travellers (spouse, children)
  const companionBlocks = unit.travellers.filter(t => t.id !== primary.id).map(t => {
    const tF = (q.finance || {})[t.id] || {};
    const tH = (q.history || {})[t.id] || {};
    const tFM = tF.multiAnswers || {};
    const isChild = isAdultTraveller(t) === false || t.type === "Child";
    const tName = `${t.firstName || ""} ${t.lastName || ""}`.trim() || t.type;
    const rows = isChild
      ? [
          row("Occupation / schooling", mapMultiAnswers(tFM, {"preschool":"Preschool","school":"School Student","college":"College Student","infant":"Not Enrolled (Infant)"})),
          row("Visited other countries?", yn(tH.prevTravel)),
          row("Previous refusals?", yn(tH.refusal)),
          row("Entry refusal?", yn(tH.border)),
          row("Criminal record?", yn(tH.criminalRecord)),
        ]
      : [
          row("Occupation", mapMultiAnswers(tFM, occMapPrimary)),
          row("ITRs reflect occupation?", ["occ-employed","occ-freelancer","occ-pensioner","occ-business"].some(k => tFM[k]) ? (itrMap[tF.itr] || "") : ""),
          row("Visited other countries?", yn(tH.prevTravel)),
          row("Previous refusals?", yn(tH.refusal)),
          row("Entry refusal?", yn(tH.border)),
          row("Criminal record?", yn(tH.criminalRecord)),
        ];
    const body = rows.join("");
    if (!body) return "";
    return `<div style="border:1.5px solid var(--line);border-radius:var(--radius);overflow:hidden;margin-bottom:14px">
      <div style="background:#f8fafc;padding:8px 14px;display:flex;align-items:center;gap:8px">
        <span style="font-size:16px">👥</span>
        <span style="font-weight:700;font-size:13px;color:var(--navy)">${escapeHtml(tName)} — ${escapeHtml(t.type || "Companion")}</span>
      </div>
      <div style="padding:0 14px">${body}</div>
    </div>`;
  }).join("");

  const body = s1 + s2 + s3 + s4 + s5 + companionBlocks;
  if (!body) return null;
  const nameHeader = `<div style="margin-bottom:14px;padding:12px 14px;background:var(--navy);border-radius:var(--radius)">
    <div style="font-size:11px;color:rgba(255,255,255,0.65);margin-bottom:2px">Traveller</div>
    <div style="font-size:16px;font-weight:700;color:#fff">${escapeHtml(unitName)}</div>
  </div>`;
  return `<div style="padding-bottom:4px">${nameHeader}${body}</div>`;
}

function buildAnswersHtmlFromRecord(r, unitName) {
  // Helper: normalise Creator field value → display string (skip empty)
  const val = (fieldVal) => {
    if (fieldVal === null || fieldVal === undefined || fieldVal === "") return "";
    if (Array.isArray(fieldVal)) {
      return fieldVal.map(v =>
        v && typeof v === "object" ? (v.display_value || v.value || Object.values(v).find(Boolean) || "") : String(v)
      ).filter(Boolean).join(", ");
    }
    // Creator sometimes wraps single values: {display_value: "X", value: "X"}
    if (typeof fieldVal === "object") {
      if (fieldVal.display_value !== undefined) return String(fieldVal.display_value).trim();
      const vals = Object.values(fieldVal).filter(v => v && typeof v !== "object");
      return [...new Set(vals)].join(", ");
    }
    return String(fieldVal).trim();
  };

  // Build one Q&A row
  const row = (question, fieldVal, { highlight } = {}) => {
    const v = val(fieldVal);
    if (!v) return "";
    const ansColor = highlight ? "color:var(--teal);font-weight:600" : "color:var(--navy)";
    return `<div style="padding:10px 0;border-bottom:1px solid var(--line)">
      <div style="font-size:12px;color:var(--muted);margin-bottom:3px">${escapeHtml(question)}</div>
      <div style="font-size:14px;${ansColor}">${escapeHtml(v)}</div>
    </div>`;
  };

  // Build a section card
  const section = (icon, title, color, rows) => {
    const body = Array.isArray(rows) ? rows.join("") : rows;
    if (!body) return "";
    return `<div style="border:1.5px solid var(--line);border-radius:var(--radius);overflow:hidden;margin-bottom:14px">
      <div style="background:${color};padding:8px 14px;display:flex;align-items:center;gap:8px">
        <span style="font-size:16px">${icon}</span>
        <span style="font-weight:700;font-size:13px;color:var(--navy)">${escapeHtml(title)}</span>
      </div>
      <div style="padding:0 14px">${body}</div>
    </div>`;
  };

  const countries = val(r.Applying_for_Country1) || val(r.Applying_for_Country);
  const travelStart = val(r.Approx_Travel_Start_Date) || val(r.When_do_you_intend_to_travel) || val(r.What_is_your_intended_travel_date);
  const travelEnd   = val(r.Approx_Travel_End_Date);
  const travelDates = travelStart && travelEnd ? `${travelStart} – ${travelEnd}` : travelStart || travelEnd;

  const s1 = section("✈️", "Trip Details", "#f0fdf4", [
    row("Applying for (country / visa)", countries),
    row("Purpose of visit", r.What_is_the_purpose_of_your_visit),
    row("Exact purpose / description", r.Please_describe_your_exact_purpose_of_visit),
    row("Pre-planned itinerary?", r.Do_you_have_specific_travel_plans_or_a_pre_planned_itinerary),
    row("Approximate travel dates", travelDates),
    row("Travelling companions", r.Total_number_of_people_traveling_with_you),
    row("Marital status", r.Marital_Status),
  ]);

  const s2 = section("👤", "Inviter / Host Details", "#eff6ff", [
    row("Who is inviting you?", r.Who_is_inviting_you),
    row("Inviter related to you via", r.Is_the_inviter_related_to_you_directly_or_through_your_spouse),
    row("Type of function / event", r.Please_indicate_the_type_of_function_you_will_attend),
    row("Inviter's immigration status", r.What_is_the_inviter_s_immigration_status),
    row("Invitation letter available?", r.Do_you_have_or_will_you_have_invitation_letter_for_your_visit),
  ]);

  const s3 = section("💰", "Finances", "#fefce8", [
    row("How will you fund the trip?", r.How_will_you_be_funding_your_trip),
    row("Financial sponsor", r.Who_is_the_Financial_Sponsor),
    row("Liquid funds available", r.How_much_liquid_funds_available_to_you_to_support_your_trip),
  ]);

  const occupation = val(r.What_is_your_current_occupation) || val(r.Please_select_employment_source_of_income_of_your_spouse);
  const itr = val(r.Do_your_ITRs_from_the_last_two_years_reflect_your_current_occupation) || val(r.Do_your_spouse_s_ITRs_from_the_last_two_years_reflect_their_occupation);
  const s4 = section("💼", "Occupation & Assets", "#faf5ff", [
    row("Current occupation", occupation),
    row("Other occupation detail", r.Please_provide_more_information_about_selection || r.Please_describe_your_spouse_s_other_source_of_income_employment_which_is_not_listed_above),
    row("ITRs reflect occupation?", itr),
    row("Type of business owned", r.What_type_of_business_do_you_own || r.Please_select_your_spouse_s_ownership_type_in_business),
    row("Immovable property owned in India", r.Please_select_the_types_of_immovable_property_you_own_in_India),
    row("Other assets", r.Please_provide_which_type_of_other_assets_do_you_own),
    row("Liquid investments held", r.Please_select_what_kind_of_liquid_investment_you_hold),
    row("Other investments", r.Please_provide_which_type_of_other_investments_do_you_have),
    row("Social / community ties", r.Business_Data),
  ]);

  const s5 = section("🌍", "Travel History & Background", "#fff1f2", [
    row("Visited other countries before?", r.Own_Travel_History),
    row("Valid US visa?", r.Do_you_currently_hold_valid_USA_Visa),
    row("Previous visa refusals?", r.Do_you_have_any_previous_visa_refusals),
    row("Refusal / border details", r.Provide_details_in_Refused_data),
    row("Entry or deportation refusal?", r.Own_Entry_Refusal),
    row("Criminal record?", r.Own_Criminal_Record),
    row("Criminal record details", r.Provide_details_in_Criminal_Record),
  ]);

  const body = s1 + s2 + s3 + s4 + s5;
  if (!body) return `<p style="color:var(--muted);margin:0">No answers found in this record.</p>`;
  const nameHeader = `<div style="margin-bottom:14px;padding:12px 14px;background:var(--navy);border-radius:var(--radius)">
    <div style="font-size:11px;color:rgba(255,255,255,0.65);margin-bottom:2px">Traveller</div>
    <div style="font-size:16px;font-weight:700;color:#fff">${escapeHtml(unitName)}</div>
  </div>`;
  return `<div style="padding-bottom:4px">${nameHeader}${body}</div>`;
}

// ── Send-link helpers ──────────────────────────────────────────────────────
function qGenToken() {
  return Math.random().toString(36).slice(2, 9) + Date.now().toString(36);
}

export function qBuildLink(token, traveller) {
  const base = "https://creatorapp.zohopublic.in/hpatel_winnyedu/hiren-patel/page-perma/Questionnaire_External/gPOBJRrfKETyNXyOA5wqudJVmbS74xw6HQDzBRGOGxysKEynyCHvByh6EYD9OKyQQeutD4GUtmUDbK9TKkqvM8HFOVbQrdB3UPfP";
  // Use t.name (additional travellers) or fall back to firstName+lastName (primary)
  const travellerName = traveller
    ? (String(traveller.name || traveller.Name || "").trim() ||
       `${traveller.firstName || ""} ${traveller.lastName || ""}`.trim())
    : `${applicationData.customer?.firstName || ""} ${applicationData.customer?.lastName || ""}`.trim();
  const crmId = applicationData.deal?.crmDealId || "";
  // Map internal traveller.type to the form's Traveller_Type dropdown options.
  // Form choices: Primary Applicant | Spouse | Child | Friend | Colleague | Parent | Other
  // Internal type "primary" → "Primary Applicant"; relationship types pass through;
  // "Additional Traveller" (generic) is not a valid choice so we omit it.
  const TYPE_MAP = { primary: "Primary Applicant", "Primary Applicant": "Primary Applicant",
                     Spouse: "Spouse", spouse: "Spouse", Child: "Child", child: "Child",
                     Friend: "Friend", friend: "Friend", Colleague: "Colleague", colleague: "Colleague",
                     Parent: "Parent", parent: "Parent", Other: "Other", other: "Other" };
  const travellerType = TYPE_MAP[traveller?.type] || "";
  // All countries as array — each appended as separate param for multi-select pre-fill
  const countryList = Array.isArray(traveller?.countries)
    ? traveller.countries.filter(Boolean)
    : (typeof traveller?.countries === "string"
        ? traveller.countries.split(",").map(c => c.trim()).filter(Boolean)
        : []);
  // Convert yyyy-mm-dd → dd-MMM-yyyy to match Zoho Creator date field format
  const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  const fmtDate = (iso) => {
    if (!iso) return "";
    const [y, m, d] = iso.split("-");
    return `${d}-${MONTHS[parseInt(m, 10) - 1]}-${y}`;
  };
  const dateFrom = fmtDate(applicationData.deal?.travelDateFrom || "");
  const dateTo   = fmtDate(applicationData.deal?.travelDateTo   || "");
  const familyGroup = traveller?.id || traveller?.familyId || "";
  const params = new URLSearchParams({
    Q_Token: token,
    CRM_ID: crmId,
    Client_Name: travellerName,
    Traveller_Type: travellerType,
    ...(familyGroup ? { Family_Group: familyGroup } : {}),
    ...(traveller?.crmId ? { Primary_Traveller_ID: traveller.crmId } : {}),
    ...(dateFrom ? { Approx_Travel_Start_Date: dateFrom } : {}),
    ...(dateTo   ? { Approx_Travel_End_Date:   dateTo   } : {}),
  });
  // Creator rejects repeated keys for multi-select — pass as comma-separated single param
  if (countryList.length > 0) params.set("Applying_for_Country1", countryList.join(","));
  return `${base}?${params.toString()}`;
}

export function qGenerateLink(familyId) {
  // Each traveller gets their own token so sibling submissions can be tracked individually
  (applicationData.deal.travellers || []).forEach((t) => {
    if ((t.familyId || "family-1") === familyId) {
      t.qToken = qGenToken();
      t.qLinkSent = false;
      delete t.qCreatorRecordId;
    }
  });
  markAutoSavePending();
  rerenderQuestionnaire();
}

export function qCopyLink(familyId) {
  const traveller = (applicationData.deal.travellers || []).find(
    (t) => (t.familyId || "family-1") === familyId && t.qToken
  );
  if (!traveller) return;
  const url = qBuildLink(traveller.qToken, traveller);

  // Mark all unit travellers as link-sent
  const _linkSentAt = new Date().toISOString();
  (applicationData.deal.travellers || []).forEach((t) => {
    if ((t.familyId || "family-1") === familyId) {
      t.qLinkSent = true;
      if (!t.qLinkSentAt) t.qLinkSentAt = _linkSentAt;
    }
  });
  markAutoSavePending();

  // Clipboard write with textarea fallback for cross-origin iframes
  const doFallback = () => {
    try {
      const el = document.createElement("textarea");
      el.value = url;
      el.style.cssText = "position:fixed;top:-9999px;left:-9999px";
      document.body.appendChild(el);
      el.select();
      document.execCommand("copy");
      document.body.removeChild(el);
      toast("Link copied to clipboard.", "ok");
    } catch (_) {
      toast("Could not copy automatically — select and copy the link manually.", "warn");
    }
    rerenderQuestionnaire();
  };

  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(url).then(() => {
      toast("Link copied to clipboard.", "ok");
      rerenderQuestionnaire();
    }).catch(doFallback);
  } else {
    doFallback();
  }
}

export async function qEmailLink(familyId, travellerId) {
  // Send individual links to family members who have an email and their own token.
  // If travellerId is given, send only to that specific traveller.
  const recipients = (applicationData.deal.travellers || []).filter(
    (t) => (t.familyId || "family-1") === familyId && t.qToken && t.email
          && (!travellerId || t === travellerId || t.id === travellerId)
  );
  if (!recipients.length) {
    toast("No email address found for this traveller.", "error");
    return;
  }

  toast("Sending email…", "info");
  const _emailSentAt = new Date().toISOString();
  let sentCount = 0;
  for (const t of recipients) {
    const url  = qBuildLink(t.qToken, t);
    const name = `${t.firstName || ""} ${t.lastName || ""}`.trim() || "Traveller";
    try {
      await sendQuestionnaireEmail(t.email, name, url);
      t.qLinkSent = true;
      if (!t.qLinkSentAt) t.qLinkSentAt = _emailSentAt;
      sentCount++;
    } catch (_) {
      toast(`Failed to send email to ${t.email}. Please copy the link manually.`, "error");
    }
  }
  if (sentCount > 0) {
    markAutoSavePending();
    const emailList = recipients.slice(0, sentCount).map(t => t.email).join(", ");
    toast(`Questionnaire link${sentCount > 1 ? "s" : ""} sent to ${emailList}`, "ok");
  }
  rerenderQuestionnaire();
}

export function qResetLink(familyId) {
  (applicationData.deal.travellers || []).forEach((t) => {
    if ((t.familyId || "family-1") === familyId) {
      t.qToken = "";
      t.qLinkSent = false;
    }
  });
  markAutoSavePending();
  rerenderQuestionnaire();
}

    // ── Locked (read-only) views ──
    // A submitted questionnaire is shown on the same pages the customer filled in,
    // but locked: the answer areas are made inert and the submit buttons are hidden.
    function qLockHtml(html, title) {
      let locked = String(html).replace(/class="q-sec-body"/g, 'class="q-sec-body" inert');
      if (qState.lockedCommon) locked = locked.replace(/class="panel-body"/g, 'class="panel-body" inert');
      return `<style>
        .q-locked-view .q-sec-body[inert], .q-locked-view .panel-body[inert]{opacity:.96;filter:saturate(.9)}
        .q-locked-view .q-sec-body[inert] input, .q-locked-view .q-sec-body[inert] textarea, .q-locked-view .q-sec-body[inert] select{background:#f3f6fa !important;color:#334155 !important;cursor:default}
        .q-locked-view .submit-q, .q-locked-view button[onclick^="qSubmitCommon"], .q-locked-view button[onclick^="qSubmitFinal"], .q-locked-view button[onclick^="qAdvanceTraveller"]{display:none !important}
      </style>
      <div class="q-locked-view">
        <div class="notice teal" style="margin-bottom:14px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
          <div><strong>&#x1F512; ${escapeHtml(title)} &mdash; submitted, read-only.</strong> You can look through every page, but nothing can be changed. Contact your case officer to make corrections.</div>
          <button class="btn ghost" type="button" style="padding:6px 14px;font-size:13px" onclick="qExitLockedView()">&#x2190; Back to questionnaire</button>
        </div>
        ${qLockTravellerTabs()}
        ${locked}
      </div>`;
    }

    function qLockTravellerTabs() {
      if (!qState.lockedView) return "";
      const unit = deriveQuestionnaireUnits()[qState.activeUnitIndex];
      const list = unit ? unit.travellers : [];
      if (list.length <= 1) return "";
      const tabs = list.map((t, i) => {
        const on = i === qState.activeTravellerIndex;
        const name = `${t.firstName || ""} ${t.lastName || ""}`.trim() || t.type || `Traveller ${i + 1}`;
        return `<button type="button" class="btn${on ? " primary" : " ghost"}" style="font-size:13px;font-weight:700;padding:8px 18px;cursor:pointer" onclick="qLockSwitchTraveller(${i})">${escapeHtml(name)}</button>`;
      }).join("");
      return `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:14px"><span style="font-size:12px;font-weight:700;color:var(--muted)">Viewing answers for:</span>${tabs}</div>`;
    }

    function qLockSwitchTraveller(idx) {
      qActivateShared(deriveQuestionnaireUnits(), qState.activeUnitIndex, idx);
      qState.activeTravellerIndex = idx;
      qState.currentSection = 0;
      qState.completedSections = qQuestionnaireSectionOrder();
      rerenderQuestionnaire();
      window.scrollTo(0, 0);
    }

    function renderQuestionnaireHTML() {
      if (qState.lockedCommon) return qLockHtml(renderCommonQuestionnaireHTML(), "Case details");
      if (qState.lockedView) {
        const unit = deriveQuestionnaireUnits()[qState.activeUnitIndex];
        const t = unit ? unit.travellers[qState.activeTravellerIndex] : null;
        if (t && (qState.privateIds || []).includes(t.id)) {
          const nm = escapeHtml(`${t.firstName || ""} ${t.lastName || ""}`.trim() || "This traveller");
          return qLockHtml(`<div class="q-sec-body" style="padding:24px"><strong>${nm} filled this questionnaire through their own link.</strong><p style="margin:8px 0 0;color:var(--muted)">Their answers are private to them and are not shown here, so this page is left blank. Your case officer can see them.</p></div>`, "Your questionnaire answers");
        }
      }
      const html = renderQuestionnaireHTMLInner();
      return qState.lockedView ? qLockHtml(html, "Your questionnaire answers") : html;
    }

    // ── renderQuestionnaireHTML (source 2966-4040) — returns HTML ──
    function renderQuestionnaireHTMLInner() {
  // Show Part A (common questions) until explicitly submitted
  if (!applicationData.questionnaire.common?.submitted) {
    return renderCommonQuestionnaireHTML();
  }

  /*
   * A submitted questionnaire is permanently read-only for portal customers.
   * Do not render its editable controls again.
   */
  if (applicationData.stepStatus.questionnaireCompleted && !qState.lockedView) {
    // Show the per-unit overview (which displays each traveller's Submitted status)
    // rather than a flat locked panel — the user can still see who submitted what.
    return renderUnitOverviewHTML(deriveQuestionnaireUnits());
  }
  // ── Grouping logic: determine which questionnaire unit is active ──────────
  const _units = deriveQuestionnaireUnits();
  const _isMultiUnit = _units.length > 1;

  // Always show the unit overview first (single or multi-unit) so staff can choose fill or send-link per unit
  if (qState.viewMode !== "form") {
    return renderUnitOverviewHTML(_units);
  }

  // Clamp activeUnitIndex in case travellers changed
  if (qState.activeUnitIndex >= _units.length) qState.activeUnitIndex = 0;
  const _activeUnit = _units[Math.max(0, qState.activeUnitIndex)];
  const _activeUnitTravellers = _activeUnit ? _activeUnit.travellers : (applicationData.deal.travellers || []);

  // Keep applying-for-countries in sync with this unit's assigned destinations.
      // Each traveller has a .countries array (set in "Assign travellers to destinations").
      // Use the union of the active unit's travellers' countries. Fall back to all deal
      // destinations only when no per-traveller assignment exists (older data).
      const unitCountries = [...new Set(
        _activeUnitTravellers.flatMap(t => Array.isArray(t.countries) ? t.countries : [])
          .map(c => String(c).trim()).filter(Boolean)
      )];
      const destCountries = unitCountries.length
        ? unitCountries
        : (applicationData.deal.destination || "").split(",").map(s => s.trim()).filter(Boolean);
      const curCountries  = (applicationData.questionnaire.applyingCountries || "").split(",").map(s => s.trim()).filter(Boolean);
      // When unit assignments exist, remove any curCountries that are not in this unit's
      // assignment (strips countries added by old all-destinations logic), then merge.
      const baseCountries = unitCountries.length ? curCountries.filter(c => unitCountries.includes(c)) : curCountries;
      const mergedCountries = [...new Set([...baseCountries, ...destCountries])];
      if (mergedCountries.length && mergedCountries.join(", ") !== applicationData.questionnaire.applyingCountries) {
        applicationData.questionnaire.applyingCountries = mergedCountries.join(", ");
      }
            const adults = _activeUnitTravellers.filter(
        traveller => !isQuestionnaireChild(traveller)
      );

      const children = _activeUnitTravellers.filter(
        isQuestionnaireChild
      );
      const allTravellers = _activeUnitTravellers;
      const pas = allTravellers.filter(t => t.type === "Primary Applicant");
      const primaryTraveller = pas[0] || allTravellers[0] || {};
      const spouseTraveller = allTravellers.find(t => t.type === "Spouse" || String(t.relationship || "").toLowerCase() === "spouse");
      if (!applicationData.questionnaire.maritalStatus && spouseTraveller) {
        applicationData.questionnaire.maritalStatus = "married";
      }

      // Per-traveller: clamp and derive the traveller currently being answered for
      if (qState.activeTravellerIndex >= _activeUnitTravellers.length) qState.activeTravellerIndex = 0;
      const activeTraveller = _activeUnitTravellers[qState.activeTravellerIndex] || primaryTraveller;
      const isFirstTraveller = qState.activeTravellerIndex === 0;
      const isChildTraveller = isQuestionnaireChild(activeTraveller);
      const hasMoreTravellers = qState.activeTravellerIndex < _activeUnitTravellers.length - 1;
      const nextTraveller = hasMoreTravellers ? _activeUnitTravellers[qState.activeTravellerIndex + 1] : null;
      const activeTravellerName = `${activeTraveller.firstName||""} ${activeTraveller.lastName||""}`.trim() || "Traveller";

      const countries = (applicationData.questionnaire.applyingCountries || applicationData.deal.destination || "").split(",").map(s=>s.trim()).filter(Boolean);
      const isCanadaDest = countries.some(c => {
        const cl = c.toLowerCase();
        return cl === "canada";
      });
      const selectedPurposes = Array.isArray(
  applicationData.questionnaire.purpose
)
  ? applicationData.questionnaire.purpose
  : [];

const hasInviterPurpose = selectedPurposes.some((purpose) =>
  ["family", "friend", "family-func", "convocation"].includes(purpose)
);

const needsFamilyInviterPerson =
  selectedPurposes.includes("family");

let sections;
if (isChildTraveller) {
  sections = ["sec-children", "sec-history"];
} else {
  // Every adult traveller answers their own trip and inviter pages.
  sections = [
    "sec-trip",
    ...(hasInviterPurpose ? ["sec-inviter"] : []),
    "sec-finance", "sec-occupation", "sec-assets", "sec-ties", "sec-history"
  ];
}
      const totalSec = sections.length;
      const sectionLabels = {"sec-trip":"Your Trip","sec-inviter":"Inviter / Host","sec-finance":"Finances","sec-occupation":"Occupation","sec-assets":"Assets & Investments","sec-ties":"Home Country Ties","sec-children":"Children","sec-history":"Travel History"};

      function qOptR(group, val, title, desc="") {
        const cur = applicationData.questionnaire[group] || "";
        const sel = cur === val ? "sel" : "";
        return `<div class="q-opt ${sel}" onclick="qSelOpt(this,'${group}','${val}')" data-group="${group}" data-val="${val}">
          <div class="q-radio"></div><div class="q-opt-body"><div class="q-opt-title">${escapeHtml(title)}</div>${desc?`<div class="q-opt-desc">${escapeHtml(desc)}</div>`:""}</div></div>`;
      }

      function qOptM(key, title, desc="") {
        const multiAnswers = applicationData.questionnaire.multiAnswers || {};
        const on = multiAnswers[key] ? "msel" : "";
        return `<div class="q-opt ${on}" onclick="qTogOpt(this,'${key}')" data-mkey="${key}">
          <div class="q-chk">&#x2713;</div><div class="q-opt-body"><div class="q-opt-title">${escapeHtml(title)}</div>${desc?`<div class="q-opt-desc">${escapeHtml(desc)}</div>`:""}</div></div>`;
      }
      function qOptMulti(group, val, title, desc="") {
        const arr = Array.isArray(applicationData.questionnaire[group]) ? applicationData.questionnaire[group] : [];
        const on = arr.includes(val) ? "msel" : "";
        return `<div class="q-opt ${on}" onclick="qTogMulti(this,'${group}','${val}')" data-group="${group}" data-val="${val}">
          <div class="q-chk">&#x2713;</div><div class="q-opt-body"><div class="q-opt-title">${escapeHtml(title)}</div>${desc?`<div class="q-opt-desc">${escapeHtml(desc)}</div>`:""}</div></div>`;
      }
      function qPurposeIncludes(val) {
        const arr = Array.isArray(applicationData.questionnaire.purpose) ? applicationData.questionnaire.purpose : [];
        return arr.includes(val);
      }

      function qFinOptR(travId, key, val, title, desc="") {
        const fin = (applicationData.questionnaire.finance || {})[travId] || {};
        const sel = fin[key] === val ? "sel" : "";
        return `<div class="q-opt ${sel}" onclick="qFinSel('${travId}','${key}','${val}',this)" data-group="${travId}-${key}" data-val="${val}">
          <div class="q-radio"></div><div class="q-opt-body"><div class="q-opt-title">${escapeHtml(title)}</div>${desc?`<div class="q-opt-desc">${escapeHtml(desc)}</div>`:""}</div></div>`;
      }
      function qFinFundingOpt(travId, val, title, desc="") {
  const fin = (applicationData.questionnaire.finance || {})[travId] || {};
  const selected = Array.isArray(fin.funding)
    ? fin.funding
    : (fin.funding ? [fin.funding] : []);

  const on = selected.includes(val) ? "msel" : "";

  return `<div class="q-opt ${on}" onclick="qFinTogFunding('${travId}','${val}',this)">
    <div class="q-chk">&#x2713;</div>
    <div class="q-opt-body">
      <div class="q-opt-title">${escapeHtml(title)}</div>
      ${desc ? `<div class="q-opt-desc">${escapeHtml(desc)}</div>` : ""}
    </div>
  </div>`;
}
      function qFinOptM(travId, key, title) {
        const fin = (applicationData.questionnaire.finance || {})[travId] || {};
        const on = (fin.multiAnswers || {})[key] ? "msel" : "";
        return `<div class="q-opt ${on}" onclick="qFinTogM('${travId}','${key}',this)" data-mkey="${travId}-${key}">
          <div class="q-chk">&#x2713;</div><div class="q-opt-body"><div class="q-opt-title">${escapeHtml(title)}</div></div></div>`;
      }

      function qHistOptR(travId, key, val, title, desc="") {
        const hist = (applicationData.questionnaire.history || {})[travId] || {};
        const sel = hist[key] === val ? "sel" : "";
        return `<div class="q-opt ${sel}" onclick="qHistSel('${travId}','${key}','${val}',this)" data-group="${travId}-${key}" data-val="${val}">
          <div class="q-radio"></div><div class="q-opt-body"><div class="q-opt-title">${escapeHtml(title)}</div>${desc?`<div class="q-opt-desc">${escapeHtml(desc)}</div>`:""}</div></div>`;
      }

      function avClass(t) {
        if (t.type === "Primary Applicant") return "pb-av-pa";
        if (t.type === "Spouse") return "pb-av-sp";
        return "pb-av-ch";
      }

      function initials(t) {
        return `${(t.firstName||"")[0]||""}${(t.lastName||"")[0]||""}`.toUpperCase() || "T";
      }

      function travellerLabel(t) {
        if (t.type === "Primary Applicant") return "Primary Applicant";
        if (t.type === "Spouse") return "Spouse";
        return t.type || "Traveller";
      }

      // Progress bar
      const done = qState.completedSections.filter((sectionId) =>
  sections.includes(sectionId)
).length;
      const pct = Math.round((done / totalSec) * 100);
      const curId = sections[qState.currentSection] || sections[0];
      const pillsHtml = sections.map((id,i) => {
        let cls = "locked";
        if (qState.completedSections.includes(id)) cls = "done";
        else if (i === qState.currentSection) cls = "active";
        else if (i < qState.currentSection) cls = "";
        return `<div class="qpill ${cls}" id="qpill-${id}" onclick="qJumpSection('${id}')">${escapeHtml(sectionLabels[id])}</div>`;
      }).join("");

      // Section 1 — Trip. Display only: show the traveller being answered for their own
      // countries, and list as companions only people going to one of those countries.
      const _ownTripCountries = Array.isArray(activeTraveller.countries)
        ? activeTraveller.countries.map(c => String(c).trim()).filter(Boolean) : [];
      const tripCountries = _ownTripCountries.length ? countries.filter(c => _ownTripCountries.includes(c)) : countries;
      const _sharesCountry = (t) => !_ownTripCountries.length ||
        !Array.isArray(t.countries) || !t.countries.length ||
        t.countries.some(c => _ownTripCountries.includes(String(c).trim()));
      const questionnaireTravellerSlots = [];
      if (spouseTraveller && spouseTraveller.id !== activeTraveller.id && _sharesCountry(spouseTraveller)) questionnaireTravellerSlots.push({ trav: spouseTraveller, relation: "Spouse" });
      children.filter(c => c.id !== activeTraveller.id && _sharesCountry(c)).slice(0, 3).forEach((child, i) => questionnaireTravellerSlots.push({ trav: child, relation: `Child ${i + 1}` }));
      allTravellers
        .filter(t =>
          t.id !== activeTraveller.id &&
          (!spouseTraveller || t.id !== spouseTraveller.id) &&
          !children.slice(0, 3).some(child => child.id === t.id) &&
          _sharesCountry(t)
        )
        .forEach(t => {
          if (questionnaireTravellerSlots.length < 4) {
            const _r = t.type === "Primary Applicant" ? (activeTraveller.type === "Spouse" ? "Spouse" : "") : (t.relationship || t.type || "");
            questionnaireTravellerSlots.push({ trav: t, relation: ["Additional Traveller", "Co-Traveller", "additional traveller"].includes(_r) ? "" : _r });
          }
        });
      const companionCount = allTravellers.filter(t => t.id !== activeTraveller.id && _sharesCountry(t)).length;
      const totalPeopleTravellingValue = companionCount === 0 ? "None" : String(Math.min(companionCount, 4));
      const travellerReadonlyRows = questionnaireTravellerSlots.length
        ? questionnaireTravellerSlots.map((slot, i) => {
            const name = `${slot.trav.firstName || ""} ${slot.trav.lastName || ""}`.trim();
            return `<div class="q-field-row">
              <div class="q-field"><label>Traveller ${i + 1} Name</label><input type="text" value="${escapeHtml(name)}" readonly></div>
              <div class="q-field"><label>Traveller ${i + 1} Relation</label><input type="text" value="${escapeHtml(slot.relation)}" readonly></div>
            </div>`;
          }).join("")
        : `<div class="q-sub">No additional travellers were added in the application step.</div>`;

      // Auto-seed per-country travel dates from the deal's overall trip dates if not already set
      {
        const dealFrom = applicationData.deal.travelDateFrom || "";
        const dealTo   = applicationData.deal.travelDateTo   || "";
        if (dealFrom || dealTo) {
          if (!applicationData.questionnaire.travelDates) applicationData.questionnaire.travelDates = {};
          countries.forEach(c => {
            if (!applicationData.questionnaire.travelDates[c])
              applicationData.questionnaire.travelDates[c] = {};
            const td = applicationData.questionnaire.travelDates[c];
            if (!td.entry && dealFrom) td.entry = dealFrom;
            if (!td.exit  && dealTo)   td.exit  = dealTo;
          });
        }
      }

      const countryRows = tripCountries.length
        ? tripCountries.map(c => {
            const td = (applicationData.questionnaire.travelDates || {})[c] || {};
            return `<div class="ctt-row"><div class="ctt-ctry">${escapeHtml(c)}</div>
              <div><input type="date" value="${escapeHtml(td.entry||"")}" onchange="qSetTravelDate('${escapeHtml(c)}','entry',this.value)"></div>
              <div><input type="date" value="${escapeHtml(td.exit||"")}" onchange="qSetTravelDate('${escapeHtml(c)}','exit',this.value)"></div></div>`;
          }).join("")
        : `<div style="padding:12px;font-size:13px;color:var(--muted)">No destinations selected — go back to Step 1 and choose your destination countries.</div>`;

      const sec1 = `<div class="q-page ${curId==="sec-trip"?"active":""}" id="sec-trip">
        <div class="q-sec-card">
          <div class="q-sec-hd"><div class="q-sec-hd-row">
            <div class="q-sec-icon qsi-blue">&#x2708;&#xFE0F;</div>
            <div class="q-sec-info">
              <div class="q-sec-num">Section 1 of ${totalSec}</div>
              <div class="q-sec-title">Your Trip</div>
              <div class="q-sec-sub">Tell us about the purpose and plans for your visit</div>
            </div>
          </div>
          <div class="q-prefill-badge">&#x2705; Destination &amp; travellers pre-filled from your application</div></div>
          <div class="q-sec-body">

            <div class="q-blk">
              <div class="q-lbl">Which countries are you applying for? <span class="q-req">Required</span></div>
              <div class="q-sub">These should match the services you selected. This determines your document requirements.</div>
              ${readOnlyCountryList("Applying for countries *", tripCountries)}
            </div>

            <div class="q-blk">
              <div class="q-lbl">Total number of people traveling with you? <span class="q-req">Required</span></div>
              <div class="q-sub">This is pre-filled from the travellers added in your application and cannot be changed here.</div>
              <div class="q-field-row single">
                <div class="q-field"><label>Total number of people traveling with you?</label><input type="text" value="${escapeHtml(totalPeopleTravellingValue)}" readonly></div>
              </div>
              ${travellerReadonlyRows}
            </div>

            <div class="q-blk">
              <div class="q-lbl">What is your marital status? <span class="q-req">Required</span></div>
              <div class="q-opts c3">
                ${qOptR("maritalStatus","single","Single (Never Married)","")}
                ${qOptR("maritalStatus","married","Married","")}
                ${qOptR("maritalStatus","divorced","Divorced","")}
                ${qOptR("maritalStatus","widowed","Widowed","")}
                ${qOptR("maritalStatus","separated","Separated","")}
              </div>
            </div>

            <div class="q-blk">
              <div class="q-lbl">What is the purpose of your visit? <span class="q-req">Required</span> <span style="font-size:12px;font-weight:400;color:var(--muted)">(select all that apply)</span></div>
              <div class="q-sub">Select all reasons that apply to your trip.</div>
              <div class="q-opts c2">
                ${qOptMulti("purpose","family","To meet Family Member / Relative","Visiting parents, siblings, children, or other family")}
                ${qOptMulti("purpose","family-func","To attend family function","Wedding, birthday, anniversary, or similar celebration")}
                ${qOptMulti("purpose","tourism","Tourism (customized itinerary)","Sightseeing, leisure, or self-planned vacation travel")}
                ${qOptMulti("purpose","business","Business visit (Conference/Seminar/Meeting/Exhibition/Trade Fair/Site Visits/Receiving Training)","Conference, seminar, meeting, exhibition, or training")}
                ${qOptMulti("purpose","other","Other (Please Specify)","")}
                ${qOptMulti("purpose","friend","To meet Friend","Social visit to a friend")}
                ${qOptMulti("purpose","convocation","To attend convocation","Graduation ceremony")}
                ${qOptMulti("purpose","tourism-group","Tourism (Group itinerary)","Travelling as part of a pre-arranged group tour")}
                ${qOptMulti("purpose","transit","Transit","Passing through to reach another destination")}
                ${qOptMulti("purpose","medical","Medical Treatment","Seeking medical consultation or treatment")}
              </div>
              <div class="q-dep ${qPurposeIncludes("other")?"show":""}" id="dep-purpose-other">
                <div class="q-field-row single"><div class="q-field"><label>Please specify</label>
                  <input type="text" placeholder="Describe your purpose of visit"
                    value="${escapeHtml(applicationData.questionnaire.purposeOther||"")}"
                    oninput="qSetField('questionnaire.purposeOther',this.value)">
                </div></div>
              </div>
              <div class="q-dep ${qPurposeIncludes("family-func")?"show":""}" id="blk-function-type">
                <div class="q-sub">What type of function will you attend?</div>
                <div class="q-opts c2">
                  ${qOptR("functionType","wedding","Wedding","")}
                  ${qOptR("functionType","engagement","Engagement","")}
                  ${qOptR("functionType","reception","Reception","")}
                  ${qOptR("functionType","anniversary","Anniversary","")}
                  ${qOptR("functionType","birthday","Birthday","")}
                  ${qOptR("functionType","housewarming","Housewarming","")}
                </div>
              </div>
            </div>

            <div
  class="q-blk"
  id="blk-travel-arrangements"
  style="${
    Array.isArray(applicationData.questionnaire.purpose) &&
    applicationData.questionnaire.purpose.length
      ? ""
      : "display:none"
  }"
>
  <div class="q-lbl">Do you have specific travel plans or a pre-planned itinerary? <span class="q-req">Required</span></div>
              <div class="q-sub">Select "Yes" if you have booked your flights, hotels, or travel insurance.</div>
              <div class="qn qn-amber">&#x26A0;&#xFE0F; For Schengen / European countries, confirmed hotel, flight, and travel insurance are <strong>mandatory</strong> before submission.</div>
              <div class="q-opts c2">
                ${qOptR("arrangements","yes","Yes","")}
                ${qOptR("arrangements","no","No","")}
              </div>
            </div>

           <div
  class="q-blk ${
    ["yes", "no"].includes(applicationData.questionnaire.arrangements)
      ? ""
      : "hidden"
  }"
  style="margin-bottom:0;padding-bottom:0;border:none"
>
  <div class="q-lbl">
    ${
      applicationData.questionnaire.arrangements === "yes"
        ? "Intended travel dates for each country"
        : "When do you intend to travel?"
    }
  </div>

  <div class="q-sub">
    ${
      applicationData.questionnaire.arrangements === "yes"
        ? "Enter the intended entry and exit dates for each country."
        : "Enter your approximate entry and exit dates. You can update them later."
    }
  </div>
              <div class="ctt">
                <div class="ctt-hd"><div>Country</div><div>Approx Entry</div><div>Approx Exit</div></div>
                <div id="ctt-body">${countryRows}</div>
              </div>
            </div>

          </div>
        </div>
        <div class="q-sec-nav">
          <button class="btn-qback" style="visibility:hidden">&#x2190; Back</button>
          <button
  class="btn-qnext"
  onclick="qGoNext(
    'sec-trip',
    '${hasInviterPurpose ? "sec-inviter" : "sec-finance"}'
  )"
>
  Continue &mdash; ${hasInviterPurpose ? "Inviter" : "Finances"} &#x2192;
</button>
        </div>
      </div>`;

      // Section 2 — Inviter
      const sec2 = hasInviterPurpose
  ? `<div class="q-page ${curId==="sec-inviter"?"active":""}" id="sec-inviter">
        <div class="q-sec-card">
          <div class="q-sec-hd"><div class="q-sec-hd-row">
            <div class="q-sec-icon qsi-teal">&#x1F464;</div>
            <div class="q-sec-info">
              <div class="q-sec-num">Section 2 of ${totalSec}</div>
              <div class="q-sec-title">Who is inviting you?</div>
              <div class="q-sec-sub">Your host or inviter in the destination country</div>
            </div>
          </div></div>
          <div class="q-sec-body">
            <div class="qn qn-blue">&#x1F4A1; If travelling for tourism with no specific host, select "No one — travelling independently."</div>

            ${needsFamilyInviterPerson ? `
<div class="q-blk">
  <div class="q-lbl">Who is inviting you or who will you be staying with? <span class="q-req">Required</span> <span style="font-size:12px;font-weight:400;color:var(--muted)">(select all that apply)</span></div>
  <div class="q-opts c2">
    ${qOptMulti("inviter","father","Father","")}
    ${qOptMulti("inviter","mother","Mother","")}
    ${qOptMulti("inviter","brother","Brother","")}
    ${qOptMulti("inviter","sister","Sister","")}
    ${qOptMulti("inviter","son","Son","")}
    ${qOptMulti("inviter","daughter","Daughter","")}
    ${qOptMulti("inviter","uncle","Uncle","")}
    ${qOptMulti("inviter","aunt","Aunt","")}
    ${qOptMulti("inviter","cousin","Cousin","")}
    ${qOptMulti("inviter","grandson","Grandson","")}
    ${qOptMulti("inviter","granddaughter","Granddaughter","")}
    ${qOptMulti("inviter","husband","Husband","")}
    ${qOptMulti("inviter","wife","Wife","")}
    ${qOptMulti("inviter","grandparents","Grandparents","")}
  </div>
</div>` : ""}

            ${needsFamilyInviterPerson && applicationData.questionnaire.maritalStatus === "married" ? `<div class="q-blk">
              <div class="q-lbl">Is the inviter related to you directly, or through your spouse? <span class="q-req">Required</span></div>
              <div class="q-opts c2">
                ${qOptR("inviterRelation","direct","Directly related to me","")}
                ${qOptR("inviterRelation","spouse","Related to my spouse","")}
              </div>
            </div>` : ""}

            <div class="q-blk">
              <div class="q-lbl">What is your inviter's immigration status in the destination country? <span class="q-req">Required</span></div>
              <div class="q-sub">This determines what proof-of-status documents they need to provide.</div>
              <div class="q-opts c2">
                ${qOptR("inviterStatus","citizen","Citizen","They hold citizenship of the destination country")}
                ${qOptR("inviterStatus","pr","Permanent Resident (PR)","Holds a PR card, ILR, or equivalent")}
                ${qOptR("inviterStatus","work","Work Visa Holder","Valid work permit or work visa")}
                ${qOptR("inviterStatus","student","Student Visa Holder","Valid study permit or student visa")}
                ${qOptR("inviterStatus","dependent","Dependent Visa Holder","Holds a dependent / family visa")}
              </div>
            </div>

            <div class="q-blk">
              <div class="q-lbl">Do you have — or will you have — an invitation letter from your inviter? <span class="q-req">Required</span></div>
              <div class="q-opts c2">
                ${qOptR("invitationLetter","yes","Yes — I have one","")}
                ${qOptR("invitationLetter","will-get","I will arrange one before submission","")}
                ${qOptR("invitationLetter","no","No","")}
              </div>
              <div class="q-dep ${applicationData.questionnaire.invitationLetter === "will-get" ? "show":""}" id="dep-inv-letter">
                <div class="qn qn-teal">&#x1F4CB; A standard invitation letter template will be included in your document checklist.</div>
              </div>
            </div>

            <div class="q-blk">
              <div class="q-lbl">What is your inviter's current occupation? <span class="q-req">Required</span></div>
              <div class="q-opts c2">
                ${qOptR("inviterOccup","employed","Employed (Job)","Working for an employer")}
                ${qOptR("inviterOccup","business","Business Owner / Self-Employed","Runs own business or freelances")}
              </div>
            </div>
          </div>
        </div>
        <div class="q-sec-nav">
          <button class="btn-qback" onclick="qGoPrev('sec-inviter','sec-trip')">&#x2190; Back</button>
          <button class="btn-qnext" onclick="qGoNext('sec-inviter','sec-finance')">Continue — Finances &#x2192;</button>
        </div>
            </div>`
  : "";

      // Section 3 — Finances / Occupation / Assets (split into 3 sections per DOCX)
     const primaryFinanceTravellers =
  activeTraveller?.id ? [activeTraveller] : [];

// ── Helper: shared per-traveller derived values ────────────────────────────
function buildFinDerived(t) {
  const fin = (applicationData.questionnaire.finance || {})[t.id] || {};
  const financeAnswers = fin.multiAnswers || {};
  return {
    fin,
    financeAnswers,
    isBusiness: Boolean(financeAnswers["occ-business"]),
    isEmployed: Boolean(financeAnswers["occ-employed"]),
    isFreelancer: Boolean(financeAnswers["occ-freelancer"]),
    isHomemaker: Boolean(financeAnswers["occ-homemaker"]),
    isStudent: Boolean(financeAnswers["occ-student"]),
    isUnemployed: Boolean(financeAnswers["occ-unemployed"]),
    isPensioner: Boolean(financeAnswers["occ-pensioner"]) || Boolean(financeAnswers["occ-retired-nopension"]),
    isOtherOccupation: Boolean(financeAnswers["occ-other"]),
    shouldShowItr: ["occ-employed","occ-freelancer","occ-pensioner","occ-business"].some(k => Boolean(financeAnswers[k])),
    hasOtherAsset: Boolean(financeAnswers["asset-other"]),
    hasOtherInvestment: Boolean(financeAnswers["inv-other"]),
  };
}

// ── sec-finance: Funding & liquid funds only ───────────────────────────────
const finFundingBlocks = primaryFinanceTravellers.map(t => {
  const { fin } = buildFinDerived(t);
  return `<div class="person-block">
    <div class="person-block-hd">
      <div class="pb-av ${avClass(t)}">${escapeHtml(initials(t))}</div>
      <div class="pb-info"><div class="pb-name">${escapeHtml(`${t.firstName||""} ${t.lastName||""}`.trim())}</div>
      <div class="pb-role">${escapeHtml(travellerLabel(t))}</div></div>
    </div>
    <div class="q-blk">
      <div class="q-lbl">How will ${escapeHtml(t.firstName||"this applicant")} fund this trip? <span class="q-req">Required</span> <span style="font-size:12px;font-weight:400;color:var(--muted)">(select all that apply)</span></div>
      <div class="q-opts c2">
        ${qFinFundingOpt(t.id,"self","Self-funded","Paying from own income and savings")}
        ${qFinFundingOpt(t.id,"inviter","Inviter will fund","Host covers travel expenses")}
        ${qFinFundingOpt(t.id,"sponsor","Sponsor / Third party will pay","")}
      </div>
      <div class="q-dep ${(Array.isArray(fin.funding) ? fin.funding : [fin.funding]).includes("sponsor")?"show":""}" id="dep-${t.id}-sponsor">
        <div class="q-sub">Who is the financial sponsor? <span class="q-req">Required</span></div>
        <div class="q-opts">
          ${qFinOptR(t.id,"sponsorType","parent","Parent (Father / Mother)","")}
          ${qFinOptR(t.id,"sponsorType","spouse","Spouse (Husband / Wife)","")}
          ${qFinOptR(t.id,"sponsorType","sibling","Sibling (Brother / Sister)","")}
          ${qFinOptR(t.id,"sponsorType","extended","Extended Relative (Uncle, Aunt, Cousin)","")}
          ${qFinOptR(t.id,"sponsorType","employer","Current Employer","")}
          ${qFinOptR(t.id,"sponsorType","event","Event Organizers","")}
        </div>
        <div class="q-sub" style="margin-top:12px">What is the financial sponsor's current occupation? <span style="font-size:12px;font-weight:400;color:var(--muted)">(select all that apply)</span> <span class="q-req">Required</span></div>
        ${(() => { const f = (applicationData.questionnaire.finance || {})[t.id]; if (f && f.sponsorOccup && !SPONSOR_OCC_KEYS.some(k => (f.multiAnswers || {})["socc-" + k])) { f.multiAnswers = f.multiAnswers || {}; f.multiAnswers["socc-" + f.sponsorOccup] = true; } return ""; })()}
        <div class="q-opts c2">
          ${qFinOptM(t.id,"socc-employed","Employed (Job)")}
          ${qFinOptM(t.id,"socc-business","Business Owner / Self-Employed")}
          ${qFinOptM(t.id,"socc-retired","Retired")}
          ${qFinOptM(t.id,"socc-homemaker","Homemaker")}
          ${qFinOptM(t.id,"socc-other","Other")}
        </div>
        <div class="q-dep ${qSponsorOccupSelected(fin).includes("business")?"show":""}" id="dep-${t.id}-sponsor-biz">
          <div class="q-sub">What type of business does the financial sponsor own? <span class="q-req">Required</span></div>
          <div class="q-opts">
            ${qFinOptR(t.id,"sponsorBizType","sole","Sole Proprietorship","")}
            ${qFinOptR(t.id,"sponsorBizType","partnership","Partnership","")}
            ${qFinOptR(t.id,"sponsorBizType","pvtltd","Private Limited / LLP","")}
          </div>
        </div>
        <div class="q-sub" style="margin-top:12px">What liquid investments does the financial sponsor hold? <span style="font-size:12px;font-weight:400;color:var(--muted)">(select all that apply)</span></div>
        <div class="q-opts c2">
          ${qFinOptM(t.id,"sinv-savings","Savings Account")}
          ${qFinOptM(t.id,"sinv-fd","Fixed Deposit / RD")}
          ${qFinOptM(t.id,"sinv-mf","Mutual Funds / Shares / Demat")}
          ${qFinOptM(t.id,"sinv-other","Other Liquid Savings")}
        </div>
      </div>
    </div>
    <div class="q-blk" style="margin-bottom:0;padding-bottom:0;border:none">
      <div class="q-lbl">How much liquid funds are available to support this trip? <span class="q-req">Required</span></div>
      <div class="q-opts c2">
        ${qFinOptR(t.id,"fundsRange","4-7l","₹4 – 7 Lakh","")}
        ${qFinOptR(t.id,"fundsRange","7-10l","₹7 – 10 Lakh","")}
        ${qFinOptR(t.id,"fundsRange","10-15l","₹10 – 15 Lakh","")}
        ${qFinOptR(t.id,"fundsRange","15-20l","₹15 – 20 Lakh","")}
        ${qFinOptR(t.id,"fundsRange","20l-plus","₹20 Lakh+","")}
      </div>
    </div>
  </div>`;
}).join("");

// ── sec-occupation: Occupation & ITR ──────────────────────────────────────
function industrySectorOptions(selected) {
  const sectors = ["Accounting & Audit","Advertising & Marketing","Agriculture & Farming","Automobiles & Auto Components","Aviation & Aerospace","Banking & Financial Services","Biotechnology & Life Sciences","Chemical & Pharma","Construction & Real Estate","Consulting & Management","Defence & Security","Diamond & Jewellery","Education & Training","Energy & Power (Oil, Gas, Renewables)","Engineering & Capital Goods","Export / Import / Trading","FMCG & Consumer Goods","Food Processing & Beverages","Government & Public Sector","Healthcare & Hospitals","Hospitality, Travel & Tourism","Insurance","IT & Software","Legal Services","Logistics & Supply Chain","Manufacturing (General)","Media & Entertainment","Mining & Metals","NGO / Non-Profit / Social Sector","Printing & Packaging","Real Estate Development","Retail & E-commerce","Shipping & Maritime","Sports & Fitness","Telecommunications","Textile & Apparel","Transport & Mobility","Other"];
  return sectors.map(s => `<option value="${escapeHtml(s)}" ${selected===s?"selected":""}>${escapeHtml(s)}</option>`).join("");
}
function empIndustrySectorOptions(selected) {
  const sectors = ["Banking & Finance","Education","Government / Public Sector","Healthcare","IT / Software","Manufacturing","Retail / FMCG","Telecom","Transport & Logistics","Other"];
  return sectors.map(s => `<option value="${escapeHtml(s)}" ${selected===s?"selected":""}>${escapeHtml(s)}</option>`).join("");
}

const finOccBlocks = primaryFinanceTravellers.map(t => {
  const { fin, financeAnswers, isBusiness, isOtherOccupation, shouldShowItr } = buildFinDerived(t);
  return `<div class="person-block">
    <div class="person-block-hd">
      <div class="pb-av ${avClass(t)}">${escapeHtml(initials(t))}</div>
      <div class="pb-info"><div class="pb-name">${escapeHtml(`${t.firstName||""} ${t.lastName||""}`.trim())}</div>
      <div class="pb-role">${escapeHtml(travellerLabel(t))}</div></div>
    </div>
    <div class="q-blk">
      <div class="q-lbl">What is ${escapeHtml(t.firstName||"their")} current occupation? <span class="q-req">Required</span> <span style="font-size:12px;font-weight:400;color:var(--muted)">(select all that apply)</span></div>
      <div class="q-opts c2">
        ${qFinOptM(t.id,"occ-employed","Employed (Job)")}
        ${qFinOptM(t.id,"occ-freelancer","Self-Employed (Freelancer)")}
        ${qFinOptM(t.id,"occ-business","Business Owner")}
        ${qFinOptM(t.id,"occ-homemaker","Homemaker")}
        ${qFinOptM(t.id,"occ-pensioner","Retired with Pension")}
        ${qFinOptM(t.id,"occ-retired-nopension","Retired without Pension")}
        ${qFinOptM(t.id,"occ-student","Student")}
        ${qFinOptM(t.id,"occ-unemployed","Unemployed")}
        ${qFinOptM(t.id,"occ-other","Other — Please Specify")}
      </div>
      <div class="q-dep ${isBusiness?"show":""}" id="dep-${t.id}-biz">
        <div class="q-sub">Business details <span class="q-req">Required</span></div>
        <div class="q-field-row">
          <div class="q-field"><label>Organisation Name <span class="q-req">Required</span></label>
            <input type="text" placeholder="Business / company name"
              value="${escapeHtml(fin.bizOrgName||"")}"
              oninput="qFinSetField('${t.id}','bizOrgName',this.value)">
          </div>
          <div class="q-field"><label>Type of Business <span class="q-req">Required</span></label>
            <select onchange="qFinSetField('${t.id}','bizType',this.value)">
              <option value="">Select</option>
              <option value="sole" ${fin.bizType==="sole"?"selected":""}>Sole Proprietorship</option>
              <option value="partnership" ${fin.bizType==="partnership"?"selected":""}>Partnership</option>
              <option value="pvtltd" ${fin.bizType==="pvtltd"?"selected":""}>Private Limited (Pvt Ltd)</option>
              <option value="publtd" ${fin.bizType==="publtd"?"selected":""}>Public Limited (Ltd)</option>
              <option value="llp" ${fin.bizType==="llp"?"selected":""}>Limited Liability Partnership (LLP)</option>
              <option value="other" ${fin.bizType==="other"?"selected":""}>Other</option>
            </select>
          </div>
        </div>
        <div class="q-field-row">
          <div class="q-field"><label>Industry / Sector</label>
            <select onchange="qFinSetField('${t.id}','bizIndustry',this.value)">
              <option value="">Select sector</option>
              ${industrySectorOptions(fin.bizIndustry)}
            </select>
          </div>
          <div class="q-field"><label>Your Position / Role</label>
            <select onchange="qFinSetField('${t.id}','bizPosition',this.value)">
              <option value="">Select</option>
              <option value="Director" ${fin.bizPosition==="Director"?"selected":""}>Director</option>
              <option value="Managing Director" ${fin.bizPosition==="Managing Director"?"selected":""}>Managing Director</option>
              <option value="Proprietor" ${fin.bizPosition==="Proprietor"?"selected":""}>Proprietor</option>
              <option value="Partner" ${fin.bizPosition==="Partner"?"selected":""}>Partner</option>
              <option value="CEO / Managing Partner" ${fin.bizPosition==="CEO / Managing Partner"?"selected":""}>CEO / Managing Partner</option>
              <option value="Chairman" ${fin.bizPosition==="Chairman"?"selected":""}>Chairman</option>
              <option value="Trustee" ${fin.bizPosition==="Trustee"?"selected":""}>Trustee</option>
              <option value="Other" ${fin.bizPosition==="Other"?"selected":""}>Other</option>
            </select>
          </div>
        </div>
        <div class="q-field-row">
          <div class="q-field"><label>Business Start Date <span class="q-req">Required</span></label>
            <input type="date"
              value="${escapeHtml(fin.bizStartDate||"")}"
              oninput="qFinSetField('${t.id}','bizStartDate',this.value)">
          </div>
          <div class="q-field"><label>City <span class="q-req">Required</span></label>
            <input type="text" placeholder="City"
              value="${escapeHtml(fin.bizCity||"")}"
              oninput="qFinSetField('${t.id}','bizCity',this.value)">
          </div>
        </div>
        <div class="q-field-row">
          <div class="q-field"><label>Country <span class="q-req">Required</span></label>
            <input type="text" placeholder="Country"
              value="${escapeHtml(fin.bizCountry||"India")}"
              oninput="qFinSetField('${t.id}','bizCountry',this.value)">
          </div>
          <div class="q-field"><label>Annual Turnover (INR)</label>
            <input type="number" placeholder="Amount in INR"
              value="${escapeHtml(String(fin.bizTurnover||""))}"
              oninput="qFinSetField('${t.id}','bizTurnover',this.value)">
          </div>
        </div>
        <div class="q-field-row single">
          <div class="q-field"><label>Total Annual Income (INR)</label>
            <input type="number" placeholder="Amount in INR"
              value="${escapeHtml(String(fin.bizIncome||""))}"
              oninput="qFinSetField('${t.id}','bizIncome',this.value)">
          </div>
        </div>
      </div>
    </div>
    <div class="q-blk" id="dep-${t.id}-occ-other" style="${isOtherOccupation ? "" : "display:none"}">
      <div class="q-lbl">Please provide more information about ${escapeHtml(t.firstName||"their")} occupation <span class="q-req">Required</span></div>
      <div class="q-field-row single"><div class="q-field">
        <input type="text" placeholder="Please specify your occupation"
          value="${escapeHtml(fin.moreInfo||"")}"
          oninput="qFinSetField('${t.id}','moreInfo',this.value)">
      </div></div>
      <div class="q-field-row single"><div class="q-field">
        <label>Annual Income (INR)</label>
        <input type="number" placeholder="Amount in INR"
          value="${escapeHtml(String(fin.otherIncome||""))}"
          oninput="qFinSetField('${t.id}','otherIncome',this.value)">
      </div></div>
    </div>
    <div class="q-blk" id="dep-${t.id}-itr" style="${shouldShowItr ? "" : "display:none"}">
      <div class="q-lbl">Do ${escapeHtml(t.firstName||"their")} ITRs from the last 2 years reflect their current occupation? <span class="q-req">Required</span></div>
      <div class="q-opts c2">
        ${qFinOptR(t.id,"itr","yes","Yes — ITR reflects current occupation","")}
        ${qFinOptR(t.id,"itr","notsure","Not sure","")}
        ${qFinOptR(t.id,"itr","no","No — ITR shows different occupation","e.g. recently changed jobs")}
        ${qFinOptR(t.id,"itr","nofile","Does not file an ITR","")}
      </div>
    </div>
  </div>`;
}).join("");

// Spouse occupation is now answered in their own per-traveller sec-occupation section.

// ── sec-assets: Property & investments ────────────────────────────────────
const finAssetBlocks = primaryFinanceTravellers.map(t => {
  const { fin, financeAnswers, hasOtherAsset, hasOtherInvestment } = buildFinDerived(t);
  return `<div class="person-block">
    <div class="person-block-hd">
      <div class="pb-av ${avClass(t)}">${escapeHtml(initials(t))}</div>
      <div class="pb-info"><div class="pb-name">${escapeHtml(`${t.firstName||""} ${t.lastName||""}`.trim())}</div>
      <div class="pb-role">${escapeHtml(travellerLabel(t))}</div></div>
    </div>
    <div class="q-blk">
      <div class="q-lbl">What types of property does ${escapeHtml(t.firstName||"this applicant")} own in India? <span class="q-req">Required</span> <span style="font-size:12px;font-weight:400;color:var(--muted)">(select all that apply)</span></div>
      <div class="q-opts c2">
        ${qFinOptM(t.id,"asset-house","House")}
        ${qFinOptM(t.id,"asset-shop","Shop")}
        ${qFinOptM(t.id,"asset-office","Office")}
        ${qFinOptM(t.id,"asset-building","Building")}
        ${qFinOptM(t.id,"asset-flat","Apartment")}
        ${qFinOptM(t.id,"asset-factory","Factory")}
        ${qFinOptM(t.id,"asset-shed","Shed")}
        ${qFinOptM(t.id,"asset-warehouse","Warehouse")}
        ${qFinOptM(t.id,"asset-plot","Plot")}
        ${qFinOptM(t.id,"asset-land","Land")}
        ${qFinOptM(t.id,"asset-none","None")}
        ${qFinOptM(t.id,"asset-other","Other")}
      </div>
      <div class="q-field-row single" id="dep-${t.id}-asset-other" style="margin-top:10px;${hasOtherAsset ? "" : "display:none"}">
        <div class="q-field"><label>Please describe the other property type <span class="q-req">Required</span></label>
          <input type="text" placeholder="Describe any property type not listed above"
            value="${escapeHtml(fin.otherAssetDesc||"")}"
            oninput="qFinSetField('${t.id}','otherAssetDesc',this.value)"></div>
      </div>
    </div>
    <div class="q-blk" style="margin-bottom:0;padding-bottom:0;border:none">
      <div class="q-lbl">What liquid investments does ${escapeHtml(t.firstName||"this applicant")} hold? <span class="q-req">Required</span> <span style="font-size:12px;font-weight:400;color:var(--muted)">(select all that apply)</span></div>
      <div class="q-opts c2">
        ${qFinOptM(t.id,"inv-stocks","Stock Market")}
        ${qFinOptM(t.id,"inv-bank","Bank Savings")}
        ${qFinOptM(t.id,"inv-fd","Fixed Deposits (FD)")}
        ${qFinOptM(t.id,"inv-mf","Mutual Funds")}
        ${qFinOptM(t.id,"inv-ppf","PPF (Public Provident Fund)")}
        ${qFinOptM(t.id,"inv-epf","EPF (Employee Provident Fund)")}
        ${qFinOptM(t.id,"inv-bonds","Bonds")}
        ${qFinOptM(t.id,"inv-gold","Gold")}
        ${qFinOptM(t.id,"inv-postal","Postal Certificate / Savings")}
        ${qFinOptM(t.id,"inv-none","I do not have any investments")}
        ${qFinOptM(t.id,"inv-other","Other")}
      </div>
      <div class="q-field-row single" id="dep-${t.id}-inv-other" style="margin-top:10px;${hasOtherInvestment ? "" : "display:none"}">
        <div class="q-field"><label>Please describe the other investment type <span class="q-req">Required</span></label>
          <input type="text" placeholder="Describe any investment type not listed above"
            value="${escapeHtml(fin.otherInvestment||"")}"
            oninput="qFinSetField('${t.id}','otherInvestment',this.value)"></div>
      </div>
    </div>
  </div>`;
}).join("");

      const secFinanceIdx  = sections.indexOf("sec-finance")  + 1;
      const secOccIdx      = sections.indexOf("sec-occupation") + 1;
      const secAssetsIdx   = sections.indexOf("sec-assets")    + 1;
      const nextAfterAssets = sections.includes("sec-ties") ? "sec-ties" : "sec-history";

      const sec3 = `<div class="q-page ${curId==="sec-finance"?"active":""}" id="sec-finance">
        <div class="q-sec-card">
          <div class="q-sec-hd"><div class="q-sec-hd-row">
            <div class="q-sec-icon qsi-amber">&#x1F4B0;</div>
            <div class="q-sec-info">
              <div class="q-sec-num">Section ${secFinanceIdx} of ${totalSec}</div>
              <div class="q-sec-title">Finances</div>
              <div class="q-sec-sub">How will this trip be funded and how much money is available?</div>
            </div>
          </div></div>
          <div class="q-sec-body">
            ${finFundingBlocks}
          </div>
        </div>
        <div class="q-sec-nav">
          <button class="btn-qback" onclick="qGoPrev('sec-finance','${hasInviterPurpose ? "sec-inviter" : "sec-trip"}')">&#x2190; Back</button>
          <button class="btn-qnext" onclick="qGoNext('sec-finance','sec-occupation')">Continue — Occupation &#x2192;</button>
        </div>
      </div>

      <div class="q-page ${curId==="sec-occupation"?"active":""}" id="sec-occupation">
        <div class="q-sec-card">
          <div class="q-sec-hd"><div class="q-sec-hd-row">
            <div class="q-sec-icon qsi-amber">&#x1F4BC;</div>
            <div class="q-sec-info">
              <div class="q-sec-num">Section ${secOccIdx} of ${totalSec}</div>
              <div class="q-sec-title">Occupation</div>
              <div class="q-sec-sub">What does each traveller currently do for work or study?</div>
            </div>
          </div></div>
          <div class="q-sec-body">
            ${finOccBlocks}
          </div>
        </div>
        <div class="q-sec-nav">
          <button class="btn-qback" onclick="qGoPrev('sec-occupation','sec-finance')">&#x2190; Back</button>
          <button class="btn-qnext" onclick="qGoNext('sec-occupation','sec-assets')">Continue — Assets &amp; Investments &#x2192;</button>
        </div>
      </div>

      <div class="q-page ${curId==="sec-assets"?"active":""}" id="sec-assets">
        <div class="q-sec-card">
          <div class="q-sec-hd"><div class="q-sec-hd-row">
            <div class="q-sec-icon qsi-amber">&#x1F3E0;</div>
            <div class="q-sec-info">
              <div class="q-sec-num">Section ${secAssetsIdx} of ${totalSec}</div>
              <div class="q-sec-title">Assets &amp; Investments</div>
              <div class="q-sec-sub">Property and investments in India show strong roots and intent to return</div>
            </div>
          </div></div>
          <div class="q-sec-body">
            <div class="qn qn-teal">&#x1F3C6; Every asset you declare counts in your favour — declare everything honestly.</div>
            ${finAssetBlocks}
          </div>
        </div>
        <div class="q-sec-nav">
          <button class="btn-qback" onclick="qGoPrev('sec-assets','sec-occupation')">&#x2190; Back</button>
          <button class="btn-qnext" onclick="qGoNext('sec-assets','${nextAfterAssets}')">Continue — Home Country Ties &#x2192;</button>
        </div>
      </div>`;

      // Section 4 — Ties to India (answered per-traveller)
      const tiesBlocks = [activeTraveller].filter(t => t?.id).map(pa => {
        const ties = (applicationData.questionnaire.ties || {})[pa.id] || {};
        function tieOptM(key, title, desc="") {
          const on = (ties.multiAnswers || {})[key] ? "msel" : "";
          return `<div class="q-opt ${on}" onclick="qTieTogM('${pa.id}','${key}',this)" data-mkey="${pa.id}-${key}">
            <div class="q-chk">&#x2713;</div><div class="q-opt-body"><div class="q-opt-title">${escapeHtml(title)}</div>${desc?`<div class="q-opt-desc">${escapeHtml(desc)}</div>`:""}</div></div>`;
        }
        return `<div class="person-block">
          <div class="person-block-hd">
            <div class="pb-av pb-av-pa">${escapeHtml(initials(pa))}</div>
            <div class="pb-info"><div class="pb-name">${escapeHtml(`${pa.firstName||""} ${pa.lastName||""}`.trim())}</div>
            <div class="pb-role">Principal Applicant</div></div>
          </div>
          <div class="q-blk" style="margin-bottom:0;padding-bottom:0;border:none">
            <div class="q-lbl">Does ${escapeHtml(pa.firstName||"this applicant")} hold any position or membership? <span class="q-req">Required</span> <span style="font-size:12px;font-weight:400;color:var(--muted)">(select all that apply)</span></div>
            <div class="q-sub">Every community role is evidence of strong ties to India — a key factor in demonstrating intent to return.</div>
            <div class="q-opts">
              ${tieOptM("housing","Position in Housing Society","Chairman, Secretary, Treasurer or committee member")}
              ${tieOptM("social","Social or community group","Samaj, cultural group, community association")}
              ${tieOptM("bizassoc","Business or trade association","Chamber of commerce, trade body")}
              ${tieOptM("coop","Credit or Co-operative society","")}
              ${tieOptM("vol","Voluntary position in Hospital, School, or NGO","")}
              ${tieOptM("religious","Religious group, trust, or temple","")}
              ${tieOptM("service","Service club","Lions Club, Rotary Club, Jaycees")}
              ${tieOptM("member","Active member (no formal position)","")}
              ${tieOptM("none","No position or membership","")}
            </div>
          </div>
        </div>`;
      }).join("");

      const nextAfterTies = "sec-history";
      const sec4 = `<div class="q-page ${curId==="sec-ties"?"active":""}" id="sec-ties">
        <div class="q-sec-card">
          <div class="q-sec-hd"><div class="q-sec-hd-row">
            <div class="q-sec-icon qsi-green">&#x1F1EE;&#x1F1F3;</div>
            <div class="q-sec-info">
              <div class="q-sec-num">Section 4 of ${totalSec}</div>
              <div class="q-sec-title">Your Ties to India</div>
              <div class="q-sec-sub">Strong ties to home are the foundation of a successful visitor visa</div>
            </div>
          </div></div>
          <div class="q-sec-body">
            <div class="qn qn-teal">&#x1F3C6; Every community role, position, and responsibility you hold in India is evidence that you have strong reasons to return.</div>
            ${tiesBlocks}
          </div>
        </div>
        <div class="q-sec-nav">
          <button class="btn-qback" onclick="qGoPrev('sec-ties','sec-assets')">&#x2190; Back</button>
          <button class="btn-qnext" onclick="qGoNext('sec-ties','${nextAfterTies}')">Continue &#x2192;</button>
        </div>
      </div>`;

      // Section 5 — Children (one child at a time in per-traveller model)
      const childSlots = isChildTraveller ? [activeTraveller] : [];
      const childBlocks = childSlots.map((ch,i) => {
        const chi = (applicationData.questionnaire.childrenInfo || {})[ch.id] || {};
        function chOptR(key, val, title) {
          const sel = chi[key] === val ? "sel" : "";
          return `<div class="q-opt ${sel}" onclick="qChiSel('${ch.id}','${key}','${val}',this)" data-group="${ch.id}-${key}" data-val="${val}">
            <div class="q-radio"></div><div class="q-opt-body"><div class="q-opt-title">${escapeHtml(title)}</div></div></div>`;
        }
        const age = ch.dob ? Math.floor((Date.now() - new Date(ch.dob)) / (365.25*24*3600*1000)) : "?";
        return `<div class="person-block">
          <div class="person-block-hd">
            <div class="pb-av pb-av-ch">C${i+1}</div>
            <div class="pb-info"><div class="pb-name">${escapeHtml(`${ch.firstName||""} ${ch.lastName||""}`.trim())}</div>
            <div class="pb-role">Child · Age ${age}</div></div>
          </div>
          <div class="q-blk" style="margin-bottom:0;padding-bottom:0;border:none">
            <div class="q-lbl">What is ${escapeHtml(ch.firstName||"this child")} currently doing? <span class="q-req">Required</span></div>
            <div class="q-opts c2">
              ${chOptR("doing","preschool","Pre-School / Nursery")}
              ${chOptR("doing","school","School Student")}
              ${chOptR("doing","college","College Student")}
              ${chOptR("doing","infant","Not enrolled (Infant)")}
            </div>
          </div>
        </div>`;
      }).join("");

      const sec5 = isChildTraveller ? `<div class="q-page ${curId==="sec-children"?"active":""}" id="sec-children">
        <div class="q-sec-card">
          <div class="q-sec-hd"><div class="q-sec-hd-row">
            <div class="q-sec-icon qsi-teal">&#x1F476;</div>
            <div class="q-sec-info">
              <div class="q-sec-num">Section 1 of ${totalSec}</div>
              <div class="q-sec-title">About ${escapeHtml(activeTraveller.firstName || "Child")}</div>
              <div class="q-sec-sub">A few details about this traveller</div>
            </div>
          </div>
          <div class="q-prefill-badge">&#x2705; Name and age pre-filled from your application</div></div>
          <div class="q-sec-body">
            ${childBlocks}
          </div>
        </div>
        <div class="q-sec-nav">
          <button class="btn-qback" onclick="qGoPrev('sec-children','sec-history')">&#x2190; Back</button>
          <button class="btn-qnext" onclick="qGoNext('sec-children','sec-history')">Continue — Travel History &#x2192;</button>
        </div>
      </div>` : "";

      // Section 6 — Travel History (per-traveller: only the active traveller)
      const histBlocks = [activeTraveller].filter(t => t?.id).map(t => {
        const hist = (applicationData.questionnaire.history || {})[t.id] || {};
        const age = t.dob ? Math.floor((Date.now() - new Date(t.dob)) / (365.25*24*3600*1000)) : 99;
        const isAdult = t.type === "Child" ? false : age >= 18;
        return `<div class="person-block">
          <div class="person-block-hd">
            <div class="pb-av ${avClass(t)}">${escapeHtml(initials(t))}</div>
            <div class="pb-info"><div class="pb-name">${escapeHtml(`${t.firstName||""} ${t.lastName||""}`.trim())}</div>
            <div class="pb-role">${escapeHtml(travellerLabel(t))}</div></div>
          </div>
          <div class="q-blk">
            <div class="q-lbl">Has ${escapeHtml(t.firstName||"this person")} ever visited any country internationally? <span class="q-req">Required</span></div>
            <div class="q-opts c2">
              ${qHistOptR(t.id,"prevTravel","yes","Yes — has travelled internationally","")}
              ${qHistOptR(t.id,"prevTravel","no","No — this is the first international trip","")}
            </div>
            <div class="q-dep ${hist.prevTravel==="yes"?"show":""}" id="dep-${t.id}-prevtravel">
              <div class="qn qn-teal">&#x2728; Previous international travel significantly strengthens the application. Visa copies and entry/exit stamps will be added to your checklist.</div>
            </div>
          </div>
          ${isCanadaDest ? `<div class="q-blk">
            <div class="q-lbl">Does ${escapeHtml(t.firstName||"this person")} currently hold a valid USA visa? <span class="q-req">Required</span></div>
            <div class="q-opts c2">
              ${qHistOptR(t.id,"usaVisa","yes","Yes","")}
              ${qHistOptR(t.id,"usaVisa","no","No","")}
            </div>
          </div>` : ""}
          <div class="q-blk">
            <div class="q-lbl">Has ${escapeHtml(t.firstName||"this person")} ever been refused a visa for any country? <span class="q-req">Required</span></div>
            <div class="q-opts c2">
              ${qHistOptR(t.id,"refusal","yes","Yes","")}
              ${qHistOptR(t.id,"refusal","no","No","")}
            </div>
            <div class="q-dep ${hist.refusal==="yes"?"show":""}" id="dep-${t.id}-refusal">
              <div class="qn qn-amber">&#x1F4A1; Please be honest — consulates can verify this. Your case officer will help you address it.</div>
              <div class="q-field-row single" style="margin-top:8px"><div class="q-field"><label>Which country, when, and reason given? <span class="q-req">Required</span></label>
                <input type="text" placeholder="e.g. UK visa refused in 2022 — insufficient funds"
                  value="${escapeHtml(hist.refusalDetail||"")}"
                  oninput="qHistSetField('${t.id}','refusalDetail',this.value)">
              </div></div>
            </div>
          </div>
          <div class="q-blk">
            <div class="q-lbl">Has ${escapeHtml(t.firstName||"this person")} ever had a criminal conviction, driving offence, outstanding proceedings, or court judgment? <span class="q-req">Required</span></div>
            <div class="q-sub">Include cautions, fixed penalty notices, and any outstanding civil proceedings.</div>
            <div class="q-opts c2">
              ${qHistOptR(t.id,"criminalRecord","yes","Yes","")}
              ${qHistOptR(t.id,"criminalRecord","no","No","")}
            </div>
            <div class="q-dep ${hist.criminalRecord==="yes"?"show":""}" id="dep-${t.id}-criminal">
              <div class="q-field-row single" style="margin-top:8px"><div class="q-field"><label>Please provide details <span class="q-req">Required</span></label>
                <textarea rows="2" placeholder="What happened, when, and outcome"
                  oninput="qHistSetField('${t.id}','criminalDetail',this.value)">${escapeHtml(hist.criminalDetail||"")}</textarea>
              </div></div>
            </div>
          </div>
                    <div class="q-blk" style="margin-bottom:0;padding-bottom:0;border:none">
            <div class="q-lbl">
              Has ${escapeHtml(t.firstName||"this person")} ever been refused entry at a border, deported, overstayed, or breached immigration conditions?
              <span class="q-req">Required</span>
            </div>
            <div class="q-opts c2">
              ${qHistOptR(t.id,"border","yes","Yes","")}
              ${qHistOptR(t.id,"border","no","No","")}
            </div>
            <div class="q-dep ${hist.border==="yes"?"show":""}" id="dep-${t.id}-border">
              <div class="q-field-row single" style="margin-top:8px">
                <div class="q-field">
                  <label>Country, approximate year, and details <span class="q-req">Required</span></label>
                  <textarea rows="2"
                    placeholder="Explain what happened, where, when, and the reason"
                    oninput="qHistSetField('${t.id}','borderDetail',this.value)">${escapeHtml(hist.borderDetail||"")}</textarea>
                </div>
              </div>
            </div>
          </div>
        </div>`;
      }).join("");

      const prevSec = isChildTraveller ? "sec-children" : "sec-ties";
      const nextTravellerName = nextTraveller
        ? `${nextTraveller.firstName||""} ${nextTraveller.lastName||""}`.trim() || (nextTraveller.type || "Next Person")
        : "";
      const lastSectionButton = hasMoreTravellers
        ? `<button class="btn-qnext submit-q" onclick="qAdvanceTraveller()">&#x2713; Submit my profile &#x2192;</button>`
        : `<button class="btn-qnext submit-q" onclick="qSubmitFinal()">&#x2713; Submit my profile &#x2192;</button>`;

      // Consent checkbox — only for link-fills in corporate/friends multi-unit apps
      const _consentAppType = (applicationData.deal.applicationType || "").toLowerCase();
      const _consentNeedsCheckbox = (_consentAppType === "corporate" || _consentAppType === "friends")
        && _isMultiUnit
        && ((_activeUnit?.travellers[0] || {}).qFillMode || "owner") === "link";
      const _consentChecked = !!((applicationData.questionnaire.unitConsents || {})[(_activeUnit && _activeUnit.familyId) || "family-1"]);
      const _consentBlock = _consentNeedsCheckbox ? `
        <div style="margin-top:16px;padding:14px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px">
          <label style="display:flex;align-items:flex-start;gap:10px;cursor:pointer">
            <input type="checkbox" id="q-consent-cb" ${_consentChecked ? "checked" : ""}
              onchange="qToggleConsent(this)"
              style="width:16px;height:16px;margin-top:2px;flex-shrink:0;accent-color:var(--teal)">
            <span style="font-size:13px;line-height:1.5">
              <strong>I consent to data sharing</strong><br>
              I agree that my questionnaire answers and uploaded documents may be shared with the case coordinator handling my application.
            </span>
          </label>
        </div>` : "";

      const sec6 = `<div class="q-page ${curId==="sec-history"?"active":""}" id="sec-history">
        <div class="q-sec-card">
          <div class="q-sec-hd"><div class="q-sec-hd-row">
            <div class="q-sec-icon qsi-purple">&#x1F6C2;</div>
            <div class="q-sec-info">
              <div class="q-sec-num">Section ${totalSec} of ${totalSec} — Almost there!</div>
              <div class="q-sec-title">Travel History</div>
              <div class="q-sec-sub">Previous travel experience is one of the strongest factors in your favour</div>
            </div>
          </div></div>
          <div class="q-sec-body">
            <div class="qn qn-blue">&#x1F3C6; Every country anyone in your group has previously visited builds credibility. Even one prior visa significantly strengthens the application.</div>
            ${histBlocks}
            ${_consentBlock}
          </div>
        </div>
        <div class="q-sec-nav">
          <button class="btn-qback" onclick="qGoPrev('sec-history','${prevSec}')">&#x2190; Back</button>
          ${lastSectionButton}
        </div>
      </div>`;

      return `
        <section class="wizard-panel">
          <div class="panel-head">
            <div>
              <h3>Case Questionnaire${_isMultiUnit ? ` — ${escapeHtml(_activeUnit.label)}` : ""}</h3>
              <p>Your answers generate your personalised document checklist and prepare your application file.</p>
            </div>
            ${(!qState.lockedView && (_isMultiUnit || (_activeUnit?.travellers?.length || 0) > 1)) ? `<button class="btn" type="button" onclick="qBackToOverview()">&#x2190; All Questionnaires</button>` : ""}
          </div>
          <div class="panel-body">
            ${!isFirstTraveller ? `
            <div class="notice blue" style="margin-bottom:16px">
              <strong>&#x1F464; Answering for: ${escapeHtml(activeTravellerName)}</strong>
              <span>${escapeHtml(activeTraveller.type || "Traveller")} &mdash; traveller ${qState.activeTravellerIndex + 1} of ${_activeUnitTravellers.length}. Your Trip and Inviter start from the first traveller's answers &mdash; change anything that is different for ${escapeHtml(activeTravellerName)}.</span>
            </div>` : ""}
            ${_activeUnit && _activeUnit.minorOnly ? `
            <div class="notice amber" style="margin-bottom:16px">
              <strong>&#x1F9D2; Filling on behalf of a minor</strong>
              <span>This questionnaire is for <strong>${escapeHtml(_activeUnit.label)}</strong>, who is a minor.
              As their parent or guardian, please answer the questions on their behalf.</span>
            </div>` : ""}
            <div class="q-prog-wrap">
              <div class="q-prog-card">
                <div class="q-prog-top">
                  <div class="q-prog-label" id="qprog-label">Section 1 of ${totalSec}</div>
                  <div class="q-prog-pct" id="qprog-pct">${pct}% complete</div>
                </div>
                <div class="q-prog-bg"><div class="q-prog-fill" id="qprog-bar" style="width:${pct}%"></div></div>
                <div class="q-pills">${pillsHtml}</div>
              </div>
            </div>
            <div id="q-sections-container">
              ${sec1}${sec2}${sec3}${sec4}${sec5}${sec6}
            </div>
          </div>
        </section>`;
    }

    // ── q* field & navigation helpers (source 8598-8952) ──
    function qSelOpt(el, group, val) {
      // deselect siblings in same section scope
      const scope = el.closest(".q-blk, .q-dep");
      if (scope) scope.querySelectorAll(`.q-opt[data-group="${group}"]`).forEach(o => o.classList.remove("sel"));
      el.classList.add("sel");
      setByPath(applicationData, `questionnaire.${group}`, val);
qHandleDep(group, val);

// These answers control blocks that are conditionally included in the rendered
// questionnaire HTML, so changing either one must rebuild the island. Without
// this, validation sees the new value while the dependent field remains absent
// (or stale) in the current DOM.
if (group === "arrangements" || group === "maritalStatus") {
  rerenderQuestionnaire();
}

markAutoSavePending();
    }

    function qTogOpt(el, key) {
      el.classList.toggle("msel");
      if (!applicationData.questionnaire.multiAnswers) applicationData.questionnaire.multiAnswers = {};
      applicationData.questionnaire.multiAnswers[key] = el.classList.contains("msel");
      markAutoSavePending();
    }
    function qTogMulti(el, group, val) {
      let arr = Array.isArray(applicationData.questionnaire[group]) ? applicationData.questionnaire[group].slice() : [];
      const idx = arr.indexOf(val);
      if (idx >= 0) arr.splice(idx, 1); else arr.push(val);
      setByPath(applicationData, `questionnaire.${group}`, arr);
      el.classList.toggle("msel");
      qHandleMultiDep(group, arr);

if (group === "purpose") {
  rerenderQuestionnaire();
}

markAutoSavePending();
    }

    // Toggles dependent blocks for multi-select questionnaire fields — the
    // multi-select equivalent of qHandleDep (which only handles single-select).
   function qHandleMultiDep(group, arr) {
  if (group !== "purpose") return;

  const selectedPurposes = Array.isArray(arr) ? arr : [];

  const otherEl = document.getElementById("dep-purpose-other");
  if (otherEl) {
    otherEl.classList.toggle("show", selectedPurposes.includes("other"));
  }

  const funcEl = document.getElementById("blk-function-type");
  if (funcEl) {
    funcEl.classList.toggle(
      "show",
      selectedPurposes.includes("family-func")
    );
  }

  const arrangementsEl =
    document.getElementById("blk-travel-arrangements");

  if (arrangementsEl) {
    arrangementsEl.style.display =
      selectedPurposes.length ? "" : "none";
  }
}

    function qSetField(path, val) { setByPath(applicationData, path, val); markAutoSavePending(); }
    function qSetTravelDate(country, type, val) {
      if (!applicationData.questionnaire.travelDates) applicationData.questionnaire.travelDates = {};
      if (!applicationData.questionnaire.travelDates[country]) applicationData.questionnaire.travelDates[country] = {};
      applicationData.questionnaire.travelDates[country][type] = val;
      const gapMsg = qTravelDateGapMessage();
      if (gapMsg) toast(gapMsg);
      markAutoSavePending();
    }

    function qFinSel(travId, key, val, el) {
      if (!applicationData.questionnaire.finance) applicationData.questionnaire.finance = {};
      if (!applicationData.questionnaire.finance[travId]) applicationData.questionnaire.finance[travId] = {};
      applicationData.questionnaire.finance[travId][key] = val;
      const scope = el.closest(".q-blk, .q-dep");
      if (scope) scope.querySelectorAll(`.q-opt[data-group="${travId}-${key}"]`).forEach(o => o.classList.remove("sel"));
      el.classList.add("sel");
      if (key === "funding") {
        const dep = document.getElementById(`dep-${travId}-sponsor`);
        if (dep) dep.classList.toggle("show", val === "sponsor");
      }
      if (key === "sponsorOccup") {
        const bizDep = document.getElementById(`dep-${travId}-sponsor-biz`);
        if (bizDep) bizDep.classList.toggle("show", val === "business");
      }
      markAutoSavePending();
    }
    function qFinTogFunding(travId, val, el) {
  if (!applicationData.questionnaire.finance) {
    applicationData.questionnaire.finance = {};
  }

  if (!applicationData.questionnaire.finance[travId]) {
    applicationData.questionnaire.finance[travId] = {};
  }

  const fin = applicationData.questionnaire.finance[travId];

  let selected = Array.isArray(fin.funding)
    ? [...fin.funding]
    : (fin.funding ? [fin.funding] : []);

  if (selected.includes(val)) {
    selected = selected.filter(item => item !== val);
  } else {
    selected.push(val);
  }

  fin.funding = selected;
  el.classList.toggle("msel", selected.includes(val));

  const sponsorSection = document.getElementById(`dep-${travId}-sponsor`);

  if (sponsorSection) {
    sponsorSection.classList.toggle("show", selected.includes("sponsor"));
  }

  markAutoSavePending();
}
    function qFinTogM(travId, key, el) {
  if (!applicationData.questionnaire.finance) {
    applicationData.questionnaire.finance = {};
  }

  if (!applicationData.questionnaire.finance[travId]) {
    applicationData.questionnaire.finance[travId] = {};
  }

  if (!applicationData.questionnaire.finance[travId].multiAnswers) {
    applicationData.questionnaire.finance[travId].multiAnswers = {};
  }

  el.classList.toggle("msel");

  const selected = el.classList.contains("msel");
  const answers =
    applicationData.questionnaire.finance[travId].multiAnswers;

  answers[key] = selected;
  if (key === "socc-business") document.getElementById(`dep-${travId}-sponsor-biz`)?.classList.toggle("show", selected);

  const exclusiveGroups = {
    "occ-unemployed": ["occ-employed", "occ-freelancer", "occ-business", "occ-homemaker", "occ-pensioner", "occ-retired-nopension", "occ-student", "occ-other"],
    "asset-none": ["asset-house", "asset-shop", "asset-office", "asset-building", "asset-flat", "asset-factory", "asset-shed", "asset-warehouse", "asset-plot", "asset-land", "asset-other"],
    "inv-none": ["inv-stocks", "inv-bank", "inv-fd", "inv-mf", "inv-ppf", "inv-epf", "inv-bonds", "inv-gold", "inv-postal", "inv-other"]
  };

  let clearedSelection = false;
  Object.entries(exclusiveGroups).forEach(([exclusiveKey, otherKeys]) => {
    if (!selected) return;
    const keysToClear = key === exclusiveKey
      ? otherKeys
      : (otherKeys.includes(key) ? [exclusiveKey] : []);
    keysToClear.forEach((keyToClear) => {
      clearedSelection = clearedSelection || Boolean(answers[keyToClear]);
      answers[keyToClear] = false;
      document.querySelector(`[data-mkey="${travId}-${keyToClear}"]`)?.classList.remove("msel");
    });
  });

  if (clearedSelection) {
    markAutoSavePending();
    rerenderQuestionnaire();
    return;
  }

  if (key === "occ-business") {
    const businessBlock = document.getElementById(`dep-${travId}-biz`);
    if (businessBlock) businessBlock.style.display = selected ? "block" : "none";
  }

  if (key === "occ-employed") {
    const employedBlock = document.getElementById(`dep-${travId}-employed`);
    if (employedBlock) employedBlock.style.display = selected ? "block" : "none";
  }

  if (key === "occ-freelancer") {
    const freelancerBlock = document.getElementById(`dep-${travId}-freelancer`);
    if (freelancerBlock) freelancerBlock.style.display = selected ? "block" : "none";
  }

  if (key === "occ-homemaker") {
    const homemakerBlock = document.getElementById(`dep-${travId}-homemaker`);
    if (homemakerBlock) homemakerBlock.style.display = selected ? "block" : "none";
  }

  if (key === "occ-student") {
    const studentBlock = document.getElementById(`dep-${travId}-student`);
    if (studentBlock) studentBlock.style.display = selected ? "block" : "none";
  }

  if (key === "occ-unemployed") {
    const unemployedBlock = document.getElementById(`dep-${travId}-unemployed`);
    if (unemployedBlock) unemployedBlock.style.display = selected ? "block" : "none";
  }

  if (key === "occ-pensioner" || key === "occ-retired-nopension") {
    const pensionerBlock = document.getElementById(`dep-${travId}-pensioner`);
    if (pensionerBlock) {
      const finAnswers = (applicationData.questionnaire.finance?.[travId]?.multiAnswers) || {};
      const isRetired = Boolean(finAnswers["occ-pensioner"]) || Boolean(finAnswers["occ-retired-nopension"]);
      pensionerBlock.style.display = isRetired ? "block" : "none";
    }
  }

  if (key === "occ-other") {
    const otherOccupationBlock =
      document.getElementById(`dep-${travId}-occ-other`);

    if (otherOccupationBlock) {
      otherOccupationBlock.style.display = selected ? "" : "none";
    }
  }

  if (key.startsWith("occ-")) {
  const traveller =
    applicationData.deal.travellers.find(
      (item) => item.id === travId
    );

  const isSpouse =
    traveller?.type === "Spouse";

  const itrOccupationKeys = [
    "occ-employed",
    "occ-freelancer",
    "occ-pensioner",
    "occ-business",
    ...(isSpouse ? ["occ-other"] : [])
  ];

  const showItr =
    itrOccupationKeys.some(
      (occupationKey) => Boolean(answers[occupationKey])
    );

  const itrBlock =
    document.getElementById(`dep-${travId}-itr`);

  if (itrBlock) {
    itrBlock.style.display = showItr ? "" : "none";
  }
}

  if (key === "asset-other") {
    const otherAssetBlock =
      document.getElementById(`dep-${travId}-asset-other`);

    if (otherAssetBlock) {
      otherAssetBlock.style.display = selected ? "" : "none";
    }
  }

  if (key === "inv-other") {
    const otherInvestmentBlock =
      document.getElementById(`dep-${travId}-inv-other`);

    if (otherInvestmentBlock) {
      otherInvestmentBlock.style.display =
        selected ? "" : "none";
    }
  }

  markAutoSavePending();
}

    function qFinSetField(travId, key, val) {
      if (!applicationData.questionnaire.finance) applicationData.questionnaire.finance = {};
      if (!applicationData.questionnaire.finance[travId]) applicationData.questionnaire.finance[travId] = {};
      applicationData.questionnaire.finance[travId][key] = val;
      markAutoSavePending();
    }

    function qTieTogM(travId, key, el) {
      if (!applicationData.questionnaire.ties) applicationData.questionnaire.ties = {};
      if (!applicationData.questionnaire.ties[travId]) applicationData.questionnaire.ties[travId] = {};
      if (!applicationData.questionnaire.ties[travId].multiAnswers) applicationData.questionnaire.ties[travId].multiAnswers = {};
      el.classList.toggle("msel");
      const answers = applicationData.questionnaire.ties[travId].multiAnswers;
      const selected = el.classList.contains("msel");
      answers[key] = selected;
      if (selected && key === "none") {
        Object.keys(answers).filter(answerKey => answerKey !== "none").forEach((answerKey) => {
          answers[answerKey] = false;
          document.querySelector(`[data-mkey="${travId}-${answerKey}"]`)?.classList.remove("msel");
        });
      } else if (selected) {
        answers.none = false;
        document.querySelector(`[data-mkey="${travId}-none"]`)?.classList.remove("msel");
      }
      markAutoSavePending();
    }

    function qChiSel(travId, key, val, el) {
      if (!applicationData.questionnaire.childrenInfo) applicationData.questionnaire.childrenInfo = {};
      if (!applicationData.questionnaire.childrenInfo[travId]) applicationData.questionnaire.childrenInfo[travId] = {};
      applicationData.questionnaire.childrenInfo[travId][key] = val;
      const scope = el.closest(".q-blk");
      if (scope) scope.querySelectorAll(`.q-opt[data-group="${travId}-${key}"]`).forEach(o => o.classList.remove("sel"));
      el.classList.add("sel");
      markAutoSavePending();
    }

    function qHistSel(travId, key, val, el) {
      if (!applicationData.questionnaire.history) applicationData.questionnaire.history = {};
      if (!applicationData.questionnaire.history[travId]) applicationData.questionnaire.history[travId] = {};
      applicationData.questionnaire.history[travId][key] = val;
      const scope = el.closest(".q-blk");
      if (scope) scope.querySelectorAll(`.q-opt[data-group="${travId}-${key}"]`).forEach(o => o.classList.remove("sel"));
      el.classList.add("sel");
      // show/hide deps
      if (key === "refusal") {
        const dep = document.getElementById(`dep-${travId}-refusal`);
        if (dep) dep.classList.toggle("show", val === "yes");
      }
      if (key === "border") {
        const dep = document.getElementById(`dep-${travId}-border`);
        if (dep) dep.classList.toggle("show", val === "yes");
      }
      if (key === "prevTravel") {
        const dep = document.getElementById(`dep-${travId}-prevtravel`);
        if (dep) dep.classList.toggle("show", val === "yes");
      }
      if (key === "criminalRecord") {
        const dep = document.getElementById(`dep-${travId}-criminal`);
        if (dep) dep.classList.toggle("show", val === "yes");
      }
      markAutoSavePending();
    }

    function qHistSetField(travId, key, val) {
      if (!applicationData.questionnaire.history) applicationData.questionnaire.history = {};
      if (!applicationData.questionnaire.history[travId]) applicationData.questionnaire.history[travId] = {};
      applicationData.questionnaire.history[travId][key] = val;
      markAutoSavePending();
    }

    function qHandleDep(group, val) {
      const deps = {
        "purpose":         {"other": "dep-purpose-other", "family-func": "blk-function-type"},
        "invitationLetter":{"will-get":"dep-inv-letter"}
      };
      const map = deps[group];
      if (!map) return;
      // hide all deps for this group first
      Object.values(map).forEach(id => { const el = document.getElementById(id); if (el) el.classList.remove("show"); });
      // show matching
      const showId = map[val];
      if (showId) { const el = document.getElementById(showId); if (el) el.classList.add("show"); }
    }

    function qGoNext(fromId, toId) {
      if (qState.lockedView) { qGoPrev(null, toId); document.querySelectorAll(".qpill.active").forEach(p => p.classList.remove("active")); const lp = document.getElementById(`qpill-${toId}`); if (lp) { lp.classList.remove("locked"); lp.classList.add("active"); } return true; }
      const validationError = validateQuestionnaireSection(fromId);
      if (validationError) {
        qState.validationSection = fromId;
        toast(validationError);
        return false;
      }
      if (!qState.completedSections.includes(fromId)) qState.completedSections.push(fromId);
      // update pill
      const pill = document.getElementById(`qpill-${fromId}`);
      if (pill) { pill.classList.remove("active","locked"); pill.classList.add("done"); }
      // show next
      document.querySelectorAll(".q-page").forEach(p => p.classList.remove("active"));
      const next = document.getElementById(toId);
      if (next) next.classList.add("active");
      const sections = qQuestionnaireSectionOrder().filter(id => document.getElementById(id));
      qState.currentSection = sections.indexOf(toId);
      // update next pill
      const nextPill = document.getElementById(`qpill-${toId}`);
      if (nextPill) { nextPill.classList.remove("locked"); nextPill.classList.add("active"); }
      // update progress
      const done = qState.completedSections.filter((sectionId) =>
  sections.includes(sectionId)
).length;
      const pct = Math.round((done / sections.length) * 100);
      const progBar = document.getElementById("qprog-bar");
      const progPct = document.getElementById("qprog-pct");
      const progLbl = document.getElementById("qprog-label");
      if (progBar) progBar.style.width = `${pct}%`;
      if (progPct) progPct.textContent = `${pct}% complete`;
      if (progLbl) progLbl.textContent = `Section ${qState.currentSection + 1} of ${sections.length}`;
      window.scrollTo(0, 0);
      saveDraft(false);
      return true;
    }

    function qGoPrev(fromId, toId) {
      document.querySelectorAll(".q-page").forEach(p => p.classList.remove("active"));
      const prev = document.getElementById(toId);
      if (prev) prev.classList.add("active");
      const sections = qQuestionnaireSectionOrder().filter(id => document.getElementById(id));
      qState.currentSection = sections.indexOf(toId);
      window.scrollTo(0, 0);
    }

    // Section tabs: open any section already reached (locked ones stay closed).
    function qJumpSection(id) {
      const pill = document.getElementById(`qpill-${id}`);
      if (!pill || (pill.classList.contains("locked") && !qState.lockedView)) return;
      document.querySelectorAll(".qpill.active").forEach(p => p.classList.remove("active"));
      if (!pill.classList.contains("done")) pill.classList.add("active");
      qGoPrev(null, id);
    }

    function qToggleConsent(el) {
      const _units = deriveQuestionnaireUnits();
      const _activeUnit2 = _units[qState.activeUnitIndex] || _units[0];
      const _fid = (_activeUnit2 && _activeUnit2.familyId) || "family-1";
      if (!applicationData.questionnaire.unitConsents) applicationData.questionnaire.unitConsents = {};
      applicationData.questionnaire.unitConsents[_fid] = el.checked;
      markAutoSavePending();
    }

    function qSubmitFinal() {
      if (!qState.completedSections.includes("sec-history")) qState.completedSections.push("sec-history");
      applicationData.questionnaire.countriesText = applicationData.questionnaire.applyingCountries || applicationData.deal.destination || "";

      const units = deriveQuestionnaireUnits();
      const activeUnit = units[qState.activeUnitIndex] || units[0];
      const familyId = (activeUnit && activeUnit.familyId) || "family-1";

      // For link-fills in corporate/friends multi-unit apps, consent is required
      const _subAppType = (applicationData.deal.applicationType || "").toLowerCase();
      if ((_subAppType === "corporate" || _subAppType === "friends") && units.length > 1) {
        const _fillMode = (activeUnit?.travellers[0] || {}).qFillMode || "owner";
        if (_fillMode === "link" && !((applicationData.questionnaire.unitConsents || {})[familyId])) {
          toast("Please tick the consent checkbox before submitting your questionnaire.");
          return;
        }
      }

      if (activeUnit) qSaveUnitSharedData(applicationData.questionnaire.activeSharedKey || familyId);

      // Submit only the current traveller's record; submitQuestionnaire handles
      // "all travellers done → unit complete → all units done → step complete".
      submitQuestionnaire(familyId, qState.activeTravellerIndex);
    }

    function qAdvanceTraveller() {
      // Non-last travellers also submit their individual record to Zoho, then
      // return to the unit overview so the next traveller can start independently.
      qSubmitFinal();
    }

    function qIsBlank(value) {
      if (Array.isArray(value)) return value.length === 0;
      return value === undefined || value === null || String(value).trim() === "";
    }

    function qHasAnySelected(multiAnswers, keys) {
      return keys.some(key => Boolean((multiAnswers || {})[key]));
    }

    function qQuestionnaireCountries() {
      const all = (applicationData.questionnaire.applyingCountries || applicationData.deal.destination || "")
        .split(",").map(s => s.trim()).filter(Boolean);
      // Only the countries the traveller being answered for is going to.
      const units = deriveQuestionnaireUnits();
      const unit = units[qState.activeUnitIndex] || units[0];
      const trav = unit ? unit.travellers[qState.activeTravellerIndex] : null;
      const own = all.filter(c => ((trav && trav.countries) || []).includes(c));
      return own.length ? own : all;
    }

    function qIsCanadaSelected() {
      return qQuestionnaireCountries().some(country => country.toLowerCase() === "canada");
    }

    function qFirstTravelDate() {
      return Object.values(applicationData.questionnaire.travelDates || {}).find(d => d && d.entry)?.entry || "";
    }

    function qChildTravellers() {
  const units = deriveQuestionnaireUnits();
  const activeUnit = units[qState.activeUnitIndex] || units[0];
  const travellers = activeUnit ? activeUnit.travellers : applicationData.deal.travellers;
  return travellers.filter(isQuestionnaireChild).slice(0, 3);
}

    function qQuestionnaireSectionOrder() {
      const q = applicationData.questionnaire || {};
      const purposes = Array.isArray(q.purpose) ? q.purpose : [];
      const hasInviter = purposes.some(p => ["family","friend","family-func","convocation","business"].includes(p));
      const units = deriveQuestionnaireUnits();
      const activeUnit = units[qState.activeUnitIndex] || units[0];
      const travellers = activeUnit ? activeUnit.travellers : (applicationData.deal.travellers || []);
      const activeTrav = travellers[qState.activeTravellerIndex] || travellers[0];
      const isFirst = qState.activeTravellerIndex === 0;
      const isChild = activeTrav ? isQuestionnaireChild(activeTrav) : false;
      if (isChild) return ["sec-children", "sec-history"];
      return [
        "sec-trip",
        ...(hasInviter ? ["sec-inviter"] : []),
        "sec-finance", "sec-occupation", "sec-assets", "sec-ties", "sec-history"
      ];
    }

    function qSelectedKeys(multiAnswers, keys) {
      return keys.filter(key => Boolean((multiAnswers || {})[key]));
    }

    function qHasExclusiveConflict(multiAnswers, exclusiveKey, otherKeys) {
      return Boolean((multiAnswers || {})[exclusiveKey]) && qSelectedKeys(multiAnswers, otherKeys).length > 0;
    }

    function qIsSchengenCountry(country) {
      const lower = String(country || "").trim().toLowerCase();
      return lower === "schengen" || SCHENGEN_COUNTRIES.has(lower);
    }

    function qTravelDateGapMessage() {
      const countries = qQuestionnaireCountries();
      const travelDates = applicationData.questionnaire.travelDates || {};
      for (let i = 0; i < countries.length - 1; i++) {
        // Only enforce continuous-dates between consecutive Schengen countries.
        if (!qIsSchengenCountry(countries[i]) || !qIsSchengenCountry(countries[i + 1])) continue;
        const exitStr = (travelDates[countries[i]] || {}).exit;
        const entryStr = (travelDates[countries[i + 1]] || {}).entry;
        if (!exitStr || !entryStr) continue;
        const exitDate = new Date(`${exitStr}T00:00:00`);
        const entryDate = new Date(`${entryStr}T00:00:00`);
        if (Number.isNaN(exitDate.getTime()) || Number.isNaN(entryDate.getTime())) continue;
        const gapDays = Math.round((entryDate - exitDate) / (1000 * 60 * 60 * 24));
        const nextDay = new Date(exitDate);
        nextDay.setDate(nextDay.getDate() + 1);
        const nextDayStr = nextDay.toISOString().split("T")[0];
        if (gapDays < 0) {
          return `Route ${i + 2} (${countries[i + 1]}) entry (${entryStr}) overlaps with route ${i + 1} (${countries[i]}) which exits on ${exitStr}. Route ${i + 2} must start on ${exitStr} or ${nextDayStr}.`;
        }
        if (gapDays > 1) {
          return `Gap of ${gapDays} days between route ${i + 1} exit (${exitStr}) and route ${i + 2} entry (${entryStr}). Next route must start on ${exitStr} or ${nextDayStr}.`;
        }
      }
      return "";
    }

    function qValidateTravelDates() {
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      for (const country of qQuestionnaireCountries()) {
        const dates = (applicationData.questionnaire.travelDates || {})[country] || {};
        if (qIsBlank(dates.entry)) return `Please enter the intended entry date for ${country}.`;
        const entry = new Date(`${dates.entry}T00:00:00`);
        if (Number.isNaN(entry.getTime())) return `Please enter a valid entry date for ${country}.`;
        if (entry <= today) return `The intended entry date for ${country} must be after today.`;
        if (dates.exit) {
          const exit = new Date(`${dates.exit}T00:00:00`);
          if (Number.isNaN(exit.getTime())) return `Please enter a valid exit date for ${country}.`;
          if (exit <= entry) return `The exit date for ${country} must be after the entry date.`;
        }
      }
      const gapError = qTravelDateGapMessage();
      if (gapError) return gapError;
      return "";
    }

    function validateQuestionnaireSection(sectionId) {
      const q = applicationData.questionnaire || {};
      const units = deriveQuestionnaireUnits();
      const activeUnit = units[qState.activeUnitIndex] || units[0];
      const travellers = activeUnit ? activeUnit.travellers : (applicationData.deal.travellers || []);
      const primary = travellers.find(t => t.type === "Primary Applicant") || travellers[0];
      if (!primary) return "Add at least one traveller before submitting the questionnaire.";

      // Per-traveller: validate the active traveller's answers for personal sections
      const activeTrav = travellers[qState.activeTravellerIndex] || primary;
      const primaryFin = ((q.finance || {})[activeTrav.id]) || {};
      const primaryAnswers = primaryFin.multiAnswers || {};
      const primaryTies = (((q.ties || {})[activeTrav.id] || {}).multiAnswers) || {};
      const hasCanada = qIsCanadaSelected();
      const purposeArr = Array.isArray(q.purpose) ? q.purpose : [];

      const occupationKeys = ["occ-employed","occ-freelancer","occ-business","occ-homemaker","occ-pensioner","occ-retired-nopension","occ-student","occ-unemployed","occ-other"];
      const activeOccupationKeys = occupationKeys.filter(key => key !== "occ-unemployed");
      const assetKeys = ["asset-house","asset-shop","asset-office","asset-building","asset-flat","asset-factory","asset-shed","asset-warehouse","asset-plot","asset-land","asset-none","asset-other"];
      const ownedAssetKeys = assetKeys.filter(key => key !== "asset-none");
      const investmentKeys = ["inv-stocks","inv-bank","inv-fd","inv-mf","inv-ppf","inv-epf","inv-bonds","inv-gold","inv-postal","inv-none","inv-other"];
      const heldInvestmentKeys = investmentKeys.filter(key => key !== "inv-none");
      const tiesKeys = ["housing","social","bizassoc","coop","vol","religious","service","member","none"];
      const activeTiesKeys = tiesKeys.filter(key => key !== "none");

      if (sectionId === "sec-trip") {
        if (!qQuestionnaireCountries().length) return "Please select the country you are applying for.";
        if (qIsBlank(q.maritalStatus)) return "Marital Status is mandatory.";
        if (qIsBlank(q.purpose)) return "Please select the purpose of your visit.";
        if (purposeArr.includes("family-func") && qIsBlank(q.functionType)) return "Please provide the function type details for your visit.";
        if (purposeArr.includes("other") && qIsBlank(q.purposeOther)) return "Please describe your exact purpose of visit.";
        if (qIsBlank(q.arrangements)) return "Please confirm whether you have specific travel plans.";
        return qValidateTravelDates();
      }

      if (sectionId === "sec-inviter") {
        const inviterPurpose = purposeArr.some(purpose => ["family", "friend", "family-func", "convocation"].includes(purpose));
        if (!inviterPurpose) return "";
        if (purposeArr.includes("family") && qIsBlank(q.inviter)) return "Who is inviting you is mandatory for a family visit.";
        if (qIsBlank(q.inviterStatus)) return "Inviter immigration status is mandatory for the selected purpose.";
        if (qIsBlank(q.inviterOccup)) return "Inviter's current occupation is mandatory for the selected purpose.";
        if (qIsBlank(q.invitationLetter)) return "Invitation letter answer is mandatory for the selected purpose.";
        if (purposeArr.includes("family") && q.maritalStatus === "married" && qIsBlank(q.inviterRelation)) return "Please indicate whether the family inviter is related directly or through your spouse.";
        return "";
      }

      if (sectionId === "sec-finance") {
        // Only validate what is shown on the Finances page (funding + liquid funds)
        const selectedFunding = Array.isArray(primaryFin.funding) ? primaryFin.funding : (primaryFin.funding ? [primaryFin.funding] : []);
        if (!selectedFunding.length) return "Trip funding is mandatory.";
        if (selectedFunding.includes("sponsor") && qIsBlank(primaryFin.sponsorType)) return "Financial sponsor is mandatory.";
        if (selectedFunding.includes("sponsor") && !qSponsorOccupSelected(primaryFin).length) return "Financial sponsor's current occupation is mandatory.";
        if (selectedFunding.includes("sponsor") && qSponsorOccupSelected(primaryFin).includes("business") && qIsBlank(primaryFin.sponsorBizType)) return "Financial sponsor's business type is mandatory.";
        if (qIsBlank(primaryFin.fundsRange)) return "Available liquid funds is mandatory.";
        return "";
      }

      if (sectionId === "sec-occupation") {
        const tLabel = activeTrav.firstName || "This applicant";
        if (!qHasAnySelected(primaryAnswers, occupationKeys)) return `${tLabel}'s current occupation is mandatory.`;
        if (qHasExclusiveConflict(primaryAnswers, "occ-unemployed", activeOccupationKeys)) return "Unemployed cannot be selected together with another occupation.";
        if (primaryAnswers["occ-business"] && qIsBlank(primaryFin.bizType)) return "Business ownership type is mandatory.";
        if (primaryAnswers["occ-business"] && qIsBlank(primaryFin.bizOrgName)) return "Business organisation name is required.";
        if (primaryAnswers["occ-business"] && qIsBlank(primaryFin.bizStartDate)) return "Business start date is required.";
        if (primaryAnswers["occ-business"] && qIsBlank(primaryFin.bizCity)) return "Business city is required.";
        if (primaryAnswers["occ-other"] && qIsBlank(primaryFin.moreInfo)) return "Please specify the other occupation.";
        if (["occ-employed","occ-freelancer","occ-pensioner","occ-business"].some(key => primaryAnswers[key]) && qIsBlank(primaryFin.itr)) return "Please answer the ITR question.";
        return "";
      }

      if (sectionId === "sec-assets") {
        if (!qHasAnySelected(primaryAnswers, assetKeys)) return "Immovable property selection is mandatory.";
        if (qHasExclusiveConflict(primaryAnswers, "asset-none", ownedAssetKeys)) return "None cannot be selected together with a property type.";
        if (primaryAnswers["asset-other"] && qIsBlank(primaryFin.otherAssetDesc)) return "Please describe the other property type.";
        if (!qHasAnySelected(primaryAnswers, investmentKeys)) return "Liquid investment selection is mandatory.";
        if (qHasExclusiveConflict(primaryAnswers, "inv-none", heldInvestmentKeys)) return "No investments cannot be selected together with an investment type.";
        if (primaryAnswers["inv-other"] && qIsBlank(primaryFin.otherInvestment)) return "Please describe the other investment type.";
        return "";
      }

      if (sectionId === "sec-ties") {
        if (!qHasAnySelected(primaryTies, tiesKeys)) return "Social, business or community ties selection is mandatory.";
        if (qHasExclusiveConflict(primaryTies, "none", activeTiesKeys)) return "No position or membership cannot be selected together with another community role.";
        return "";
      }

      if (sectionId === "sec-children") {
        const childInfo = ((q.childrenInfo || {})[activeTrav.id]) || {};
        if (qIsBlank(childInfo.doing)) return `${activeTrav.firstName || "Child"}'s current activity is mandatory.`;
        return "";
      }

      if (sectionId === "sec-history") {
        const history = ((q.history || {})[activeTrav.id]) || {};
        const label = activeTrav.firstName || "This traveller";
        if (qIsBlank(history.prevTravel)) return `${label}'s international travel history is mandatory.`;
        if (hasCanada && qIsBlank(history.usaVisa)) return `${label}'s USA visa answer is mandatory for Canada.`;
        if (qIsBlank(history.refusal)) return `${label}'s previous visa refusal answer is mandatory.`;
        if (history.refusal === "yes" && qIsBlank(history.refusalDetail)) return `${label}'s visa refusal details are mandatory.`;
        if (qIsBlank(history.criminalRecord)) return `${label}'s criminal history answer is mandatory.`;
        if (history.criminalRecord === "yes" && qIsBlank(history.criminalDetail)) return `${label}'s criminal history details are mandatory.`;
        if (qIsBlank(history.border)) return `${label}'s entry refusal or immigration breach answer is mandatory.`;
        if (history.border === "yes" && qIsBlank(history.borderDetail)) return `${label}'s immigration breach details are mandatory.`;
      }
      return "";
    }

    function showQuestionnaireValidationSection() {
      const sectionId = qState.validationSection;
      const sections = qQuestionnaireSectionOrder();
      const index = sections.indexOf(sectionId);
      if (index < 0) return;
      qState.currentSection = index;
      rerenderQuestionnaire();
      window.setTimeout(() => window.scrollTo(0, 0), 0);
    }


    // ── validateQuestionnaireForCreator (source 8953-9036) ──
    // Pass onlyIndex to validate a single traveller; omit to validate all.
    function validateQuestionnaireForCreator(onlyIndex) {
      const units = deriveQuestionnaireUnits();
      const activeUnit = units[qState.activeUnitIndex] || units[0];
      const travellers = activeUnit ? activeUnit.travellers : (applicationData.deal.travellers || []);
      const savedIndex = qState.activeTravellerIndex;
      const indices = (onlyIndex !== undefined) ? [onlyIndex] : travellers.map((_, i) => i);
      try {
        for (const i of indices) {
          qState.activeTravellerIndex = i;
          for (const sectionId of qQuestionnaireSectionOrder()) {
            // Shared sections (trip/inviter) are only validated once (for first traveller)
            if (onlyIndex === undefined && i > 0 && (sectionId === "sec-trip" || sectionId === "sec-inviter")) continue;
            const err = validateQuestionnaireSection(sectionId);
            if (err) { qState.validationSection = sectionId; return err; }
          }
        }
      } finally {
        qState.activeTravellerIndex = savedIndex;
      }
      qState.validationSection = null;
      return "";
    }

export {
  qState, isQuestionnaireChild, renderQuestionnaireHTML, qLockSwitchTraveller, validateQuestionnaireForCreator,
  qSelOpt, qTogOpt, qTogMulti, qHandleMultiDep, qSetField, qSetTravelDate,
  qFinSel, qFinTogFunding, qFinTogM, qFinSetField, qTieTogM, qChiSel, qHistSel,
  qHistSetField, qHandleDep, qGoNext, qGoPrev, qJumpSection, qToggleConsent, qSubmitFinal, qAdvanceTraveller, qIsBlank,
  qHasAnySelected, qQuestionnaireCountries, qIsCanadaSelected, qFirstTravelDate, qChildTravellers,
  qQuestionnaireSectionOrder, validateQuestionnaireSection, showQuestionnaireValidationSection,
};
