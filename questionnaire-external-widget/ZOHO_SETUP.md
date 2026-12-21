# Zoho Creator setup — Questionnaire External widget

The traveller's page. Answers are stored in `Visitor_Visa_Questionnaire_Sales1`
(app `hiren-patel`), one record per link: a draft is updated in place until submitted.

Load, save, reopen and submit tested in Creator.

## 1. Form `Questionnaire_External_Request`

| Field link name | Type        |
|-----------------|-------------|
| `Request_Type`  | Single Line |
| `Status`        | Single Line |
| `Payload`       | Multi Line  |
| `CRM_Response`  | Multi Line  |
| `Error_Message` | Single Line |

## 2. Report `Questionnaire_External_Request_Report`

Columns, in both the list view and the detail view: `Request_Type`, `Status`,
`CRM_Response`, `Error_Message`.

**Never add `Payload` to this report.** Published reports can be read by anyone who has
the private link, and that link is visible in the page's code. `Payload` holds the link
token and the key that unlocks the reply. `CRM_Response` is encrypted with that key.

## 3. Publish

Publish the form and the report by private link and paste the two links into
`widget.html` (`FORM_PRIVATE_LINK`, `REPORT_PRIVATE_LINK`).

## 4. Workflow

Form `Questionnaire_External_Request` → On Add → On Success:

```deluge
req = Questionnaire_External_Request[ID == input.ID];
try
{
	data = input.Payload.toMap();
	key = data.get("key").toString();
	token = ifnull(data.get("token"),"").toString();
	travName = ifnull(data.get("name"),"").toString();
	type = input.Request_Type;
	if(token == "" || key.length() != 32)
	{
		req.Status = "Failed";
		req.Error_Message = "This link is not valid";
	}
	else
	{
		done = Visitor_Visa_Questionnaire_Sales1[Q_Token == token && Client_Name == travName && Draft == false];
		draft = Visitor_Visa_Questionnaire_Sales1[Q_Token == token && Client_Name == travName && Draft == true] sort by ID desc;
		recId = 0;
		if(draft.count() > 0)
		{
			recId = draft.ID;
		}
		state = "new";
		if(done.count() > 0)
		{
			state = "submitted";
		}
		else if(type == "save" || type == "submit")
		{
			a = data.get("answers").toString().toMap();
			if(recId == 0)
			{
				purpose = List();
				purpose.addAll(ifnull(a.get("What_is_the_purpose_of_your_visit"),List()));
								recId = insert into Visitor_Visa_Questionnaire_Sales1
				[
					Added_User=zoho.loginuser
					Q_Token=token
					Client_Name=travName
					CRM_ID=ifnull(data.get("crmId"),"").toString()
					Primary_Traveller_ID=ifnull(data.get("travellerId"),"").toString()
					What_is_the_purpose_of_your_visit=purpose
					Draft=true
				];
			}
			r = Visitor_Visa_Questionnaire_Sales1[ID == recId];
			r.Traveller_Type = ifnull(data.get("travellerType"),"");
			countries = List();
			countries.addAll(ifnull(data.get("countries"),List()));
			r.Applying_for_Country1 = countries;
			if(countries.size() > 0)
			{
				r.Applying_for_Country = countries.get(0);
			}

			// Multi-select answers
			x = List();
			x.addAll(ifnull(a.get("What_is_the_purpose_of_your_visit"),List()));
			r.What_is_the_purpose_of_your_visit = x;
			x = List();
			x.addAll(ifnull(a.get("Who_is_inviting_you"),List()));
			r.Who_is_inviting_you = x;
			x = List();
			x.addAll(ifnull(a.get("How_will_you_be_funding_your_trip"),List()));
			r.How_will_you_be_funding_your_trip = x;
			x = List();
			x.addAll(ifnull(a.get("What_is_your_financial_sponsor_s_current_occupation"),List()));
			r.What_is_your_financial_sponsor_s_current_occupation = x;
			x = List();
			x.addAll(ifnull(a.get("What_liquid_investments_does_the_financial_sponsor_hold_select_all_that_apply"),List()));
			r.What_liquid_investments_does_the_financial_sponsor_hold_select_all_that_apply = x;
			x = List();
			x.addAll(ifnull(a.get("What_is_your_current_occupation"),List()));
			r.What_is_your_current_occupation = x;
			x = List();
			x.addAll(ifnull(a.get("Please_select_the_types_of_immovable_property_you_own_in_India"),List()));
			r.Please_select_the_types_of_immovable_property_you_own_in_India = x;
			x = List();
			x.addAll(ifnull(a.get("Please_select_what_kind_of_liquid_investment_you_hold"),List()));
			r.Please_select_what_kind_of_liquid_investment_you_hold = x;
			x = List();
			x.addAll(ifnull(a.get("Business_Data"),List()));
			r.Business_Data = x;

			// Single-value answers
			r.Please_describe_your_exact_purpose_of_visit = ifnull(a.get("Please_describe_your_exact_purpose_of_visit"),"");
			r.Do_you_have_specific_travel_plans_or_a_pre_planned_itinerary = ifnull(a.get("Do_you_have_specific_travel_plans_or_a_pre_planned_itinerary"),"");
			r.Marital_Status = ifnull(a.get("Marital_Status"),"");
			r.Please_indicate_the_type_of_function_you_will_attend = ifnull(a.get("Please_indicate_the_type_of_function_you_will_attend"),"");
			r.What_is_the_inviter_s_immigration_status = ifnull(a.get("What_is_the_inviter_s_immigration_status"),"");
			r.What_is_your_inviter_s_current_occupation = ifnull(a.get("What_is_your_inviter_s_current_occupation"),"");
			r.Do_you_have_or_will_you_have_invitation_letter_for_your_visit = ifnull(a.get("Do_you_have_or_will_you_have_invitation_letter_for_your_visit"),"");
			r.How_much_liquid_funds_available_to_you_to_support_your_trip = ifnull(a.get("How_much_liquid_funds_available_to_you_to_support_your_trip"),"");
			r.Who_is_the_Financial_Sponsor = ifnull(a.get("Who_is_the_Financial_Sponsor"),"");
			r.What_type_of_business_do_your_financial_sponsor_own = ifnull(a.get("What_type_of_business_do_your_financial_sponsor_own"),"");
			r.Please_provide_more_information_about_selection = ifnull(a.get("Please_provide_more_information_about_selection"),"");
			r.Do_your_ITRs_from_the_last_two_years_reflect_your_current_occupation = ifnull(a.get("Do_your_ITRs_from_the_last_two_years_reflect_your_current_occupation"),"");
			r.What_type_of_business_do_you_own = ifnull(a.get("What_type_of_business_do_you_own"),"");
			r.Please_provide_which_type_of_other_assets_do_you_own = ifnull(a.get("Please_provide_which_type_of_other_assets_do_you_own"),"");
			r.Please_provide_which_type_of_other_investments_do_you_have = ifnull(a.get("Please_provide_which_type_of_other_investments_do_you_have"),"");
			r.Own_Travel_History = ifnull(a.get("Own_Travel_History"),"");
			r.Do_you_currently_hold_valid_USA_Visa = ifnull(a.get("Do_you_currently_hold_valid_USA_Visa"),"");
			r.Do_you_have_any_previous_visa_refusals = ifnull(a.get("Do_you_have_any_previous_visa_refusals"),"");
			r.Own_Entry_Refusal = ifnull(a.get("Own_Entry_Refusal"),"");
			r.Provide_details_in_Refused_data = ifnull(a.get("Provide_details_in_Refused_data"),"");
			r.Own_Criminal_Record = ifnull(a.get("Own_Criminal_Record"),"");
			r.Provide_details_in_Criminal_Record = ifnull(a.get("Provide_details_in_Criminal_Record"),"");

			// Dates
			from = ifnull(a.get("Approx_Travel_Start_Date"),"").toString();
			to = ifnull(a.get("Approx_Travel_End_Date"),"").toString();
			if(from != "")
			{
				r.Approx_Travel_Start_Date = from.toDate();
			}
			else
			{
				r.Approx_Travel_Start_Date = null;
			}
			if(to != "")
			{
				r.Approx_Travel_End_Date = to.toDate();
			}
			else
			{
				r.Approx_Travel_End_Date = null;
			}

			r.Data_Sharing_Consent = ifnull(data.get("consent"),"false").toString() == "true";
			if(type == "submit")
			{
				r.Draft = false;
				r.Questionnaire_Complete = true;
				state = "submitted";
				// Same CRM sync the old form runs on submit.
				thisapp.Sync_VistorVisa(recId);
			}
			else
			{
				state = "draft";
			}
		}
		else if(recId != 0)
		{
			state = "draft";
		}

		resp = Map();
		resp.put("state",state);
		if(type == "load" && state == "draft")
		{
			r = Visitor_Visa_Questionnaire_Sales1[ID == recId];
			a = Map();
			a.put("What_is_the_purpose_of_your_visit",r.What_is_the_purpose_of_your_visit);
			a.put("Who_is_inviting_you",r.Who_is_inviting_you);
			a.put("How_will_you_be_funding_your_trip",r.How_will_you_be_funding_your_trip);
			a.put("What_is_your_financial_sponsor_s_current_occupation",r.What_is_your_financial_sponsor_s_current_occupation);
			a.put("What_liquid_investments_does_the_financial_sponsor_hold_select_all_that_apply",r.What_liquid_investments_does_the_financial_sponsor_hold_select_all_that_apply);
			a.put("What_is_your_current_occupation",r.What_is_your_current_occupation);
			a.put("Please_select_the_types_of_immovable_property_you_own_in_India",r.Please_select_the_types_of_immovable_property_you_own_in_India);
			a.put("Please_select_what_kind_of_liquid_investment_you_hold",r.Please_select_what_kind_of_liquid_investment_you_hold);
			a.put("Business_Data",r.Business_Data);
			a.put("Please_describe_your_exact_purpose_of_visit",r.Please_describe_your_exact_purpose_of_visit);
			a.put("Do_you_have_specific_travel_plans_or_a_pre_planned_itinerary",r.Do_you_have_specific_travel_plans_or_a_pre_planned_itinerary);
			a.put("Marital_Status",r.Marital_Status);
			a.put("Please_indicate_the_type_of_function_you_will_attend",r.Please_indicate_the_type_of_function_you_will_attend);
			a.put("What_is_the_inviter_s_immigration_status",r.What_is_the_inviter_s_immigration_status);
			a.put("What_is_your_inviter_s_current_occupation",r.What_is_your_inviter_s_current_occupation);
			a.put("Do_you_have_or_will_you_have_invitation_letter_for_your_visit",r.Do_you_have_or_will_you_have_invitation_letter_for_your_visit);
			a.put("How_much_liquid_funds_available_to_you_to_support_your_trip",r.How_much_liquid_funds_available_to_you_to_support_your_trip);
			a.put("Who_is_the_Financial_Sponsor",r.Who_is_the_Financial_Sponsor);
			a.put("What_type_of_business_do_your_financial_sponsor_own",r.What_type_of_business_do_your_financial_sponsor_own);
			a.put("Please_provide_more_information_about_selection",r.Please_provide_more_information_about_selection);
			a.put("Do_your_ITRs_from_the_last_two_years_reflect_your_current_occupation",r.Do_your_ITRs_from_the_last_two_years_reflect_your_current_occupation);
			a.put("What_type_of_business_do_you_own",r.What_type_of_business_do_you_own);
			a.put("Please_provide_which_type_of_other_assets_do_you_own",r.Please_provide_which_type_of_other_assets_do_you_own);
			a.put("Please_provide_which_type_of_other_investments_do_you_have",r.Please_provide_which_type_of_other_investments_do_you_have);
			a.put("Own_Travel_History",r.Own_Travel_History);
			a.put("Do_you_currently_hold_valid_USA_Visa",r.Do_you_currently_hold_valid_USA_Visa);
			a.put("Do_you_have_any_previous_visa_refusals",r.Do_you_have_any_previous_visa_refusals);
			a.put("Own_Entry_Refusal",r.Own_Entry_Refusal);
			a.put("Provide_details_in_Refused_data",r.Provide_details_in_Refused_data);
			a.put("Own_Criminal_Record",r.Own_Criminal_Record);
			a.put("Provide_details_in_Criminal_Record",r.Provide_details_in_Criminal_Record);
			if(r.Approx_Travel_Start_Date != null)
			{
				a.put("Approx_Travel_Start_Date",r.Approx_Travel_Start_Date.toString("dd-MMM-yyyy"));
			}
			if(r.Approx_Travel_End_Date != null)
			{
				a.put("Approx_Travel_End_Date",r.Approx_Travel_End_Date.toString("dd-MMM-yyyy"));
			}
			resp.put("answers",a);
			resp.put("consent",r.Data_Sharing_Consent);
		}
		req.CRM_Response = zoho.encryption.aesEncode(key,resp.toString());
		req.Status = "Success";
	}
}
catch (e)
{
	info e;
	req.Status = "Failed";
	req.Error_Message = "Something went wrong. Please contact Winny Global.";
}
// The token and key are no longer needed.
req.Payload = "";
```

The `aesEncode` call takes no IV on purpose: the widget expects AES-256-CBC with the IV
in the first 16 bytes, which is what Deluge produces then.

## After submit

A record written by a script does not run the form's workflows, so the script calls
`Sync_VistorVisa` itself on submit. That function creates the CRM
`Visitor_Visa_Questions` record.

Differences from the old form:

- Saved drafts are not synced to CRM (the old form syncs them too).
- `Integration` is left empty, as it is for the old traveller link, so
  `Questionnaire_Complete` is not ticked on the deal.

## 5. Upload and publish the widget

```powershell
node scripts/pack-questionnaire-widget.mjs
```

Upload `questionnaire-external-widget.zip` under Widgets, add the widget to a new page,
and publish the page. The traveller link is that page's public URL with the same
parameters the portal already adds (`Q_Token`, `CRM_ID`, `Client_Name`,
`Traveller_Type`, `Primary_Traveller_ID`, `Applying_for_Country1`, travel dates).

## 6. Portal

`qBuildLink` in `src/core/questionnaire.js` and the `Send Questionaire` workflow on
`Questionnaire_Link_Email` (`baseUrl`) both hold this page's public URL.

## Local preview

With `npm run dev`, open
`/questionnaire-external-widget/widget.html?mock=1&Q_Token=test&CRM_ID=1`.
Answers are kept in the browser only.

## Page variables (required)

A published page passes a link parameter to the widget only if the page declares it as a variable.
In the page builder of `Questionnaire External`, open the `</>` icon, then Variables, and add each as Text:
`Q_Token`, `CRM_ID`, `Client_Name`, `Traveller_Type`, `Family_Group`, `Approx_Travel_Start_Date`,
`Approx_Travel_End_Date`, `Applying_for_Country1`, `Primary_Traveller_ID`.
Without them the widget shows "Link not recognised". No republish is needed after adding them.
