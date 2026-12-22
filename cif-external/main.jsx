// External CIF page: the portal's own CIF (UK, Schengen, USA, Australia) (core/cif.js) for a single traveller,
// opened from the signed link that the "Submit CIF External" workflow emails.
import React from "react";
import { createRoot } from "react-dom/client";
import "../src/styles/portal.css";
import CIF from "../src/components/cif/CIF.jsx";
import { applicationData, state } from "../src/store/runtime.js";
import { registerUi } from "../src/lib/ui.js";
import { escapeHtml } from "../src/lib/utils.js";
import { renderCIF } from "../src/core/cif.js";
// Snapshot of the Schengen/USA/Australia form definitions: a public page cannot read them from Creator.
// Refresh it when those Creator forms change.
import formMetadata from "./metadata.json";

const APP_NAME = "hiren-patel";
const FORM_NAME = "CIF_External_Request";
const REPORT_NAME = "CIF_External_Request_Report";
// Only the key at the end of each private link: the SDK rejects the full URL (401).
const FORM_PRIVATE_LINK = "v7zeuRhrBA0jfSGCd0rJDFzvBPYwn2vxVjp9eTVDTrA6v01OMB56jdyjMdOMTqgKRnOCrDWkKDk3wTW9JC01pq4NhHdHZaDRxZT9";
const REPORT_PRIVATE_LINK = "8sJtnRaWUPHu5urnjme9vCWQ2EwRbCTKJqas3QqbRKwwFkmbqhSt3p6fRBsyXVPyENXBHND50BKK4fzxGun2tt6gV4Byufqf5akg";
const TRAVELLER_ID = "external";

const root = createRoot(document.getElementById("root"));

function message(title, text) {
  root.render(
    <div style={{ maxWidth: 520, margin: "80px auto", padding: 24, textAlign: "center" }}>
      <h2>{title}</h2>
      <p>{text}</p>
    </div>
  );
}

function linkCode() {
  const parse = (search) => new URLSearchParams(search || "");
  const sources = [parse(window.__INITIAL_SEARCH__), parse((window.__REFERRER__ || "").split("?")[1])];
  try { sources.push(parse(window.parent.location.search)); } catch (e) { /* cross-origin */ }
  sources.push(parse(window.location.search));
  const found = sources.find((p) => p.get("Cif_Code"));
  return found ? found.get("Cif_Code") : "";
}

// Replies sit in a publicly listable report, so the workflow encrypts them with a
// one-time key sent in Payload (not a report column).
function newKey() {
  const abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => abc[b % abc.length]).join("");
}

// Matches zoho.encryption.aesEncode(key, text): AES-256-CBC, base64 of IV + ciphertext.
async function decrypt(b64, key) {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), "AES-CBC", false, ["decrypt"]);
  const buf = await crypto.subtle.decrypt({ name: "AES-CBC", iv: bytes.slice(0, 16) }, k, bytes.slice(16));
  return JSON.parse(new TextDecoder().decode(buf));
}

// One request record in, the processed record out.
async function request(type, payload, attempts) {
  const added = await ZOHO.CREATOR.PUBLISH.addRecords({
    app_name: APP_NAME, form_name: FORM_NAME, private_link: FORM_PRIVATE_LINK,
    payload: { data: { Request_Type: type, Status: "Pending", Payload: JSON.stringify(payload) } }
  });
  if (added.code !== 3000) throw new Error(added.message || `Creator error ${added.code}`);
  const id = added.data.ID || added.data.id;
  for (let i = 0; i < attempts; i++) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    let res = null;
    try {
      res = await ZOHO.CREATOR.PUBLISH.getRecordById({
        app_name: APP_NAME, report_name: REPORT_NAME, private_link: REPORT_PRIVATE_LINK, id, field_config: "all"
      });
    } catch (e) { /* try again */ }
    const record = res?.code === 3000 ? res.data : null;
    if (record?.Status && record.Status !== "Pending") {
      if (record.Status !== "Success") throw new Error(record.Error_Message || "The server could not process the request.");
      return record;
    }
  }
  throw new Error("The server took too long to answer. Please try again.");
}

function toast(text) {
  let box = document.querySelector(".toast-container");
  if (!box) {
    box = document.body.appendChild(document.createElement("div"));
    box.className = "toast-container";
  }
  const item = box.appendChild(document.createElement("div"));
  item.className = "toast";
  item.textContent = text;
  setTimeout(() => item.remove(), 4000);
}

// body is already-escaped HTML, the same contract as the portal's modal.
function openModal(title, body) {
  document.getElementById("modalBackdrop")?.remove();
  const el = document.body.appendChild(document.createElement("div"));
  el.id = "modalBackdrop";
  el.className = "modal-backdrop show";
  el.innerHTML = `<div class="modal"><div class="modal-head"><h3>${escapeHtml(title)}</h3><button class="btn" type="button">Close</button></div><div class="modal-body" style="max-height:60vh;overflow:auto">${body}</div></div>`;
  el.querySelector("button").addEventListener("click", () => el.remove());
}

async function start() {
  const code = linkCode().replace(/ /g, "+");
  if (!code) return message("Link not recognised", "Please open the link from your email.");
  message("Loading your form…", "");

  const key = newKey();
  const record = await request("Load CIF Link", { code, key }, 20);
  const data = await decrypt(record.CRM_Response, key);

  const draftKey = `cif_draft_${code.split(".")[0]}`;
  let draft = null;
  try { draft = JSON.parse(localStorage.getItem(draftKey)); } catch (e) { /* no draft */ }

  applicationData.deal.destination = data.country || "United Kingdom";
  applicationData.deal.travellers = [{
    id: TRAVELLER_ID,
    firstName: data.traveller?.firstName || data.name || "",
    lastName: data.traveller?.lastName || "",
    type: data.traveller?.type || "Primary Applicant"
  }];
  state.activeCifTraveller = TRAVELLER_ID;

  const type = data.type || "uk";
  Object.assign(state.cifMetadata, formMetadata);
  const instanceId = `${applicationData.deal.destination.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${type}`;
  applicationData.cifData = {
    [TRAVELLER_ID]: { instances: { [instanceId]: draft || { f1: data.f1 || {}, f2: data.f2 || {}, f3: data.f3 || {}, f4: data.f4 || {} } } }
  };

  let submitted = false;
  const saveDraft = () => {
    if (submitted) return;
    try { localStorage.setItem(draftKey, JSON.stringify(applicationData.cifData[TRAVELLER_ID].instances[instanceId])); }
    catch (e) { /* storage blocked */ }
  };
  let timer;
  state.externalCif = {
    async submit(forms) {
      saveDraft();
      const share = Boolean(state.cifShareData);
      await request("Submit CIF Link", { code, ...forms }, 80);
      // Optional: the traveller agreed that the team can see their answers.
      let shared = false;
      if (share) {
        try {
          await request("Share CIF Answers", { code, answers: JSON.stringify(applicationData.cifData[TRAVELLER_ID].instances[instanceId]) }, 80);
          shared = true;
        } catch (e) { /* the form itself is already submitted */ }
      }
      submitted = true;
      localStorage.removeItem(draftKey);
      message("Thank you", "Your Customer Information Form has been submitted to Winny Global." +
        (share ? (shared ? " Your answers can be seen by the application team." : " Your answers could not be shared, so they stay private.") : " Your answers stay private."));
    }
  };
  registerUi({
    toast,
    openModal,
    markAutoSavePending() { clearTimeout(timer); timer = setTimeout(saveDraft, 600); },
    requestRender: renderCIF
  });
  window.addEventListener("pagehide", saveDraft);
  document.addEventListener("click", () => { clearTimeout(timer); timer = setTimeout(saveDraft, 600); });

  root.render(<main style={{ maxWidth: 1080, margin: "0 auto", padding: 16 }}><CIF /></main>);
}

// The widget SDK must be ready before PUBLISH calls work.
function whenSdkReady() {
  if (!window.ZOHO?.CREATOR?.PUBLISH?.addRecords) return setTimeout(whenSdkReady, 150);
  const init = typeof ZOHO.CREATOR.init === "function" ? ZOHO.CREATOR.init() : null;
  Promise.resolve(init)
    .catch(() => {})
    .then(async () => {
      // Creator's page framework can hand over the page parameters when the URL cannot be read.
      if (!linkCode() && ZOHO.CREATOR.UTIL?.getQueryParams) {
        const params = await ZOHO.CREATOR.UTIL.getQueryParams();
        if (params?.Cif_Code) window.__INITIAL_SEARCH__ = "?Cif_Code=" + encodeURIComponent(params.Cif_Code);
      }
      await start();
    })
    .catch((error) => message("Something went wrong", error?.message || "Failed to load your form. Please refresh the page."));
}
whenSdkReady();
