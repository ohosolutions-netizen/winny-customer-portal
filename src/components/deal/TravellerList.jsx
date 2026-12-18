import React from "react";
import { applicationData } from "../../store/runtime.js";
import { addFamilyGroup, addTraveller, removeTraveller, setTravellerType } from "../../core/deal.js";
import { isAdultTraveller } from "../../core/terms.js";
import { Field } from "../fields/Field.jsx";

const DEFAULT_FAMILY_ID = "family-1";

// Returns allowed Traveller_Type options based on application type and group position
function getTravellerTypeOptions(isGroupLead, appType, currentType) {
  if (appType === "individual") return ["Primary Applicant"];
  if (appType === "corporate") {
    return isGroupLead
      ? ["Primary Applicant"]
      : ["Colleague", "Spouse", "Child", "Parent", "Other"];
  }
  if (appType === "friends") {
    return isGroupLead
      ? ["Primary Applicant"]
      : ["Friend", "Spouse", "Child", "Parent", "Other"];
  }
  // family/couple — only the group lead can be Primary Applicant
  if (isGroupLead) return ["Primary Applicant"];
  const base = ["Spouse", "Child", "Parent", "Other"];
  // If already promoted via "Set as primary" button, keep the value visible
  return currentType === "Primary Applicant" ? ["Primary Applicant", ...base] : base;
}

export default function TravellerList() {
  const travellers = applicationData.deal.travellers;
  const appType = applicationData.deal.applicationType || "family";

  // Group by familyId — each group is one "card block"
  const groups = [];
  travellers.forEach((traveller, index) => {
    const fid = traveller.familyId || DEFAULT_FAMILY_ID;
    let group = groups.find((g) => g.id === fid);
    if (!group) { group = { id: fid, members: [] }; groups.push(group); }
    group.members.push({ traveller, index });
  });

  return (
    <div className="traveller-list" id="travellerList">

      <div className="traveller-group-guide">
        <div className="traveller-guide-row">
          <span>👨‍👩‍👧</span>
          <span><strong>Same group</strong> — share one questionnaire (e.g. parent &amp; child, husband &amp; wife)</span>
        </div>
        <div className="traveller-guide-row">
          <span>👤</span>
          <span><strong>Separate group</strong> — each gets their own questionnaire (e.g. friends, sibling, colleague, grandparent with grandchild)</span>
        </div>
      </div>

      {groups.map((group, groupIndex) => {
        const lead = group.members[0]?.traveller;
        const leadName = lead
          ? `${lead.firstName || ""}${lead.lastName ? " " + lead.lastName : ""}`.trim() || `Person ${groupIndex + 1}`
          : `Person ${groupIndex + 1}`;

        return (
          <div className="traveller-group" key={group.id}>

            {/* Group members */}
            {group.members.map(({ traveller, index }, memberIndex) => {
              const isGroupLead = memberIndex === 0;
              const hasDob = String(traveller.dob || "").trim().length > 0;
              const isMinor = hasDob && !isAdultTraveller(traveller);
              const typeOptions = getTravellerTypeOptions(isGroupLead, appType, traveller.type);
              const canSetAsPrimary = !isGroupLead && hasDob && isAdultTraveller(traveller) && traveller.type !== "Primary Applicant";

              return (
              <article className="traveller-card" key={traveller.id}>
                <div className="traveller-head">
                  <div className="traveller-title">
                    <span className="avatar">
                      {isGroupLead ? (groupIndex === 0 ? "PA" : String(groupIndex + 1)) : "·"}
                    </span>
                    <span>
                      {isGroupLead
                        ? (groupIndex === 0
                            ? "Primary Applicant"
                            : appType === "family"
                              ? `Family ${groupIndex + 1}`
                              : appType === "friends"
                                ? `Group ${groupIndex + 1}`
                                : appType === "corporate"
                                  ? `Group ${groupIndex + 1}`
                                  : `Group ${groupIndex + 1}`)
                        : "Family Member"}
                    </span>
                    {isMinor && <span className="minor-badge">Minor</span>}
                  </div>
                  <div className="traveller-head-actions">
                    {canSetAsPrimary && (
                      <button
                        className="btn ghost small"
                        type="button"
                        onClick={() => setTravellerType(traveller.id, "Primary Applicant")}
                      >
                        Set as primary
                      </button>
                    )}
                    <button
                      className="btn danger"
                      type="button"
                      disabled={travellers.length === 1}
                      onClick={() => removeTraveller(traveller.id)}
                    >
                      Remove
                    </button>
                  </div>
                </div>
                <div className="form-grid three">
                  <Field label="First Name" path={`deal.travellers.${index}.firstName`} type="text" placeholder="First name" required />
                  <Field label="Last Name" path={`deal.travellers.${index}.lastName`} type="text" placeholder="Last name" required />
                  <div className="field" data-field={`deal.travellers.${index}.type`}>
                    <label>Relation / Role</label>
                    <select
                      value={typeOptions.includes(traveller.type) ? traveller.type : ""}
                      onChange={(e) => setTravellerType(traveller.id, e.target.value)}
                      disabled={appType === "individual"}
                    >
                      {!typeOptions.includes(traveller.type) && (
                        <option value="" disabled>Select relation…</option>
                      )}
                      {typeOptions.map((o) => (
                        <option value={o} key={o}>{o}</option>
                      ))}
                    </select>
                    <small className="error"></small>
                  </div>
                  <Field label="Date of Birth" path={`deal.travellers.${index}.dob`} type="date" placeholder="" required />
                  <Field label="Nationality" path={`deal.travellers.${index}.nationality`} type="text" placeholder="Indian" />
                  <Field
                    label={traveller.type === "Primary Applicant" ? "Primary Applicant Email" : "Email"}
                    path={`deal.travellers.${index}.email`}
                    type="email"
                    placeholder="traveller@example.com"
                    required={traveller.type === "Primary Applicant"}
                  />
                  <Field label="Mobile" path={`deal.travellers.${index}.mobile`} type="tel" placeholder="+91" required />
                </div>
              </article>
              );
            })}

            {/* Add member to this group — label varies by application type */}
            {appType !== "individual" && (
              <button className="family-member-add" type="button" onClick={() => addTraveller(group.id)}>
                <span aria-hidden="true">+</span>
                {appType === "family"
                  ? "Add a family member"
                  : `Add a family member to ${leadName}’s group`}
              </button>
            )}

          </div>
        );
      })}

      {/* Add independent traveller / new group — hidden for individual */}
      {appType !== "individual" && (
        <button className="add-family-group" type="button" onClick={() => addFamilyGroup()}>
          <span className="add-family-group-icon" aria-hidden="true">👤</span>
          <span className="add-family-group-copy">
            {appType === "family" ? (
              <>
                <strong>Add a separate family unit</strong>
                <small>Use this only if another family in your group needs a separate questionnaire</small>
              </>
            ) : appType === "friends" ? (
              <>
                <strong>Add another friend</strong>
                <small>Each friend gets their own questionnaire</small>
              </>
            ) : (
              <>
                <strong>Add another traveller</strong>
                <small>Each person gets their own questionnaire</small>
              </>
            )}
          </span>
          <span className="add-family-group-plus" aria-hidden="true">+</span>
        </button>
      )}

    </div>
  );
}
