import React, { useEffect, useRef } from "react";
import * as CifMod from "../../core/cif.js";
import { renderCIF, closeAllCmsDropdowns, cifSendLink } from "../../core/cif.js";
import { applicationData } from "../../store/runtime.js";
import { setByPath } from "../../lib/utils.js";
import { markAutoSavePending, toast } from "../../lib/ui.js";
import { isBirthDateField, validators } from "../../lib/validators.js";
import { sanitizeMobileField, validateFieldFormat } from "../../core/fieldFormat.js";
import { cifMarkInstanceDirtyFromPath } from "../../core/cif.js";

// CIF is a self-contained imperative island (see core/cif.js). renderCIF() writes
// into qs("#stepCIF"), so this component just provides that container and drives
// the lifecycle: expose the inline cif*/cms* handlers (+ renderCIF for the
// setTimeout(renderCIF,0) select triggers) on window, run renderCIF() on mount,
// and delegate data-bind input/blur exactly like the original global handleInput
// / handleFieldBlur (the CIF's raw inputs are not React-controlled).
const CIF_HANDLERS = [
  "cifSwitchTraveller", "cifSwitchInstance", "cifSwitchStage", "cifSwitchCategory",
  "cifSwitchGenericCategory", "cifGoToCategoryOffset", "cifSetYesNo", "cifToggleMulti",
  "cifSchengenToggleMulti", "cifAddSubformRow", "cifRemoveSubformRow", "cifGenericAddRow",
  "cifGenericRemoveRow", "cifRetryMetadata", "cifSaveTraveller",
  "cmsToggle", "cmsSelect", "cmsRemove", "cmsClear", "cmsFilter",
  "cifSwitchFamilyUnit", "cifAISuggestDesignations", "cifAddRole", "cifRemoveRole",
  "cifSendLink", "cifToggleShare",
];

// Tracks the last toast message shown to deduplicate rapid-fire identical toasts
// (browser date pickers fire multiple input+change events per edit).
let _lastBirthDateToast = "";
let _lastBirthDateToastTimer = null;

function cifHandleInput(event) {
  const field = event.target.closest("[data-bind]");
  if (!field) return;
  const isBirthDate = field.type === "date" && (
    field.dataset.birthDate === "true" || isBirthDateField(field.dataset.bind)
  );
  if (field.type === "date" && field.value) {
    // Reject any date whose year is not exactly four digits (browser allows typing
    // arbitrary-length years into <input type="date">).
    const yearMatch = /^(\d+)-/.exec(field.value);
    if (yearMatch && yearMatch[1].length !== 4) {
      field.value = "";
      validateFieldFormat(field);
      if (event.type === "change") toast("Enter a valid date with a four-digit year");
      setByPath(applicationData, field.dataset.bind, "");
      cifMarkInstanceDirtyFromPath(field.dataset.bind);
      markAutoSavePending();
      return;
    }
    const dateValidator = isBirthDate ? validators.birthDate : validators.date;
    const dateError = dateValidator(field.value);
    validateFieldFormat(field);
    if (dateError && event.type === "change" && dateError !== _lastBirthDateToast) {
      _lastBirthDateToast = dateError;
      clearTimeout(_lastBirthDateToastTimer);
      _lastBirthDateToastTimer = setTimeout(() => { _lastBirthDateToast = ""; }, 3000);
      toast(dateError);
    }
  }
  // Passport expiry inline warning (matches HTML v9 checkPassportExpiry logic)
  if (field.dataset.expiryWarn === "true" && field.type === "date") {
    const warnEl = field.parentElement && field.parentElement.querySelector(".pp-expiry-warn");
    if (warnEl) {
      if (!field.value) {
        warnEl.style.display = "none";
        field.style.borderColor = "";
      } else {
        const expiry = new Date(field.value);
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const sixMonths = new Date(today);
        sixMonths.setMonth(sixMonths.getMonth() + 6);
        field.style.borderColor = "";
        if (expiry <= today) {
          field.style.borderColor = "var(--red, #e53935)";
          warnEl.className = "pp-expiry-warn error";
          warnEl.style.display = "flex";
          warnEl.innerHTML = '<span class="wi">🚫</span><span><strong>Passport has already expired.</strong> A valid passport is required to apply for a visa. Please renew before proceeding.</span>';
        } else if (expiry < sixMonths) {
          const daysLeft = Math.floor((expiry - today) / (1000 * 60 * 60 * 24));
          const months = Math.floor(daysLeft / 30);
          const days = daysLeft % 30;
          const remaining = months > 0
            ? months + " month" + (months > 1 ? "s" : "") + (days > 0 ? " " + days + " day" + (days > 1 ? "s" : "") : "")
            : days + " day" + (days > 1 ? "s" : "");
          field.style.borderColor = "var(--amber, #f59e0b)";
          warnEl.className = "pp-expiry-warn warn";
          warnEl.style.display = "flex";
          warnEl.innerHTML = `<span class="wi">⚠️</span><span><strong>Passport expires in ${remaining}.</strong> Most countries require at least 6 months validity beyond your travel dates. We strongly recommend renewing your passport before applying.</span>`;
        } else {
          warnEl.style.display = "none";
          field.style.borderColor = "var(--teal, #26c6da)";
        }
      }
    }
  }
  if (field.type === "tel") sanitizeMobileField(field);
  if (/\.U_S_Social_Security_Number$/.test(field.dataset.bind || "")) {
    const digits = field.value.replace(/\D/g, "").slice(0, 9);
    const formatted = digits.length > 5
      ? `${digits.slice(0,3)}-${digits.slice(3,5)}-${digits.slice(5)}`
      : digits.length > 3
      ? `${digits.slice(0,3)}-${digits.slice(3)}`
      : digits;
    if (formatted !== field.value) field.value = formatted;
  }
  // Passport number fields: uppercase only, strip lowercase
  if (/Passport_Number|passport_number|Passport_number_or_travel_document|Prev_Passport_Number|Spouse_s_passport_number/i.test(field.dataset.bind || "")) {
    const upper = field.value.replace(/[^A-Z0-9]/g, s => s === s.toUpperCase() ? s : s.toUpperCase()).toUpperCase();
    if (upper !== field.value) {
      const pos = field.selectionStart;
      field.value = upper;
      field.setSelectionRange(pos, pos);
    }
  }
  setByPath(applicationData, field.dataset.bind, field.type === "checkbox" ? field.checked : field.value);
  cifMarkInstanceDirtyFromPath(field.dataset.bind);
  markAutoSavePending();
  // Clear required-empty highlight as soon as the user starts typing / selecting
  if (field.value !== "" && field.value !== null && field.value !== undefined) {
    const wrapper = field.closest(".cifx-field");
    if (wrapper && wrapper.classList.contains("invalid")) {
      wrapper.classList.remove("invalid");
      const errEl = wrapper.querySelector(".cifx-err");
      if (errEl) errEl.remove();
    }
  }
  // AI suggestion: update designation dropdown when job title field changes
  // path format: cifData.{travId}.instances.{instanceId}.f1.Your_job_title
  if (/\.Your_job_title$/.test(field.dataset.bind || "")) {
    const travId = (field.dataset.bind || "").split(".")[1];
    if (travId && window.cifAISuggestDesignations) window.cifAISuggestDesignations(travId);
  }
}

function cifHandleBlur(event) {
  const field = event.target.closest("[data-bind]");
  if (!field) return;
  validateFieldFormat(field);
  // Clear the "required but empty" highlight once the user fills the field
  const wrapper = field.closest(".cifx-field");
  if (wrapper && wrapper.classList.contains("invalid")) {
    const val = field.type === "checkbox" ? field.checked : field.value;
    if (val !== "" && val !== null && val !== undefined) {
      wrapper.classList.remove("invalid");
      const errEl = wrapper.querySelector(".cifx-err");
      if (errEl) errEl.remove();
    }
  }
}

export default function CIF() {
  const ref = useRef(null);

  useEffect(() => {
    CIF_HANDLERS.forEach((n) => { window[n] = CifMod[n]; });
    // Wrap renderCIF so the AI suggestion panel refreshes on every re-render
    window.renderCIF = () => {
      renderCIF();
      // After render, populate AI suggestion dropdown for each visible AI panel
      setTimeout(() => {
        document.querySelectorAll("[id^='cif-ai-desig-'], [id^='cif-role-picker-']").forEach(el => {
          const travId = el.id.replace(/^cif-(ai-desig|role-picker)-/, "");
          if (window.cifAISuggestDesignations) window.cifAISuggestDesignations(travId);
        });
      }, 0);
    };

    renderCIF();
    setTimeout(() => {
      document.querySelectorAll("[id^='cif-ai-desig-'], [id^='cif-role-picker-']").forEach(el => {
        const travId = el.id.replace(/^cif-(ai-desig|role-picker)-/, "");
        if (window.cifAISuggestDesignations) window.cifAISuggestDesignations(travId);
      });
    }, 0);

    const el = ref.current;
    el.addEventListener("input", cifHandleInput);
    el.addEventListener("change", cifHandleInput);
    el.addEventListener("focusout", cifHandleBlur);

    const onScroll = (e) => closeAllCmsDropdowns(e);
    const onDocClick = (e) => { if (!e.target.closest(".cms-wrap")) closeAllCmsDropdowns(e); };
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    document.addEventListener("click", onDocClick);

    return () => {
      el.removeEventListener("input", cifHandleInput);
      el.removeEventListener("change", cifHandleInput);
      el.removeEventListener("focusout", cifHandleBlur);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
      document.removeEventListener("click", onDocClick);
    };
  }, []);

  return <section id="stepCIF" className="wizard-step active" ref={ref} />;
}
