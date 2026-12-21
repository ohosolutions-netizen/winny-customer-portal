# Questionnaire widget — go-live progress

| # | Step | Who | Status |
|---|------|-----|--------|
| 1 | Build widget, script and setup guide; test locally | Claude | Done |
| 2 | Read existing workflows in Creator; match required questions and CRM sync | Claude | Done |
| 3 | Create form `Questionnaire_External_Request` and its 5 fields | Claude | Done (checked: all 5 link names) |
| 4 | Report (created automatically): remove `Payload` from its views; publish form and report by private link | Claude | Done (`Payload` removed from web, phone and tablet views; report Edit, Duplicate and Delete actions removed) |
| 5 | Add the On Success workflow script | Claude | Done (`Questionnaire External OnAdd`, saved and enabled; load path has run) |
| 6 | Paste private links into the widget and rebuild the zip | Claude | Done |
| 7 | Upload widget, add it to a new page, publish the page | You | Done (page `Questionnaire External` published by public link; opens without sign-in) |
| 8 | Test with a test deal: load, save, reopen, submit, reopen | Both | Done (load, save, reopen, submit tested) |
| 9 | Point the portal's "Send link to traveller" at the new page; upload portal | Claude, then you | Email workflow and portal code updated, portal zip built; upload not done |

Setup details: [ZOHO_SETUP.md](ZOHO_SETUP.md)
