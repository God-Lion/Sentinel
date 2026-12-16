Today is {{today}}.
A request from the owner:
Title: {{title}}
Details: {{description}}
{{#if preferences}}

{{preferences}}
{{/if}}
{{#if memory}}

{{memory}}
{{/if}}

Decide what this request needs, and reply with the plan as JSON.
- If you can answer it completely yourself (from what you know and the owner's notes), put the whole answer in `answer` and set needsResearch and needsDrafting to false.
- If it needs facts you do not have (the web, the owner's mail, calendar or documents), set needsResearch to true.
- If something must be written for the owner or changed in a connected service (an email, a reply, an invitation, a calendar entry), set needsDrafting to true.
- If the owner is telling you how they like things done, save it with notes_save tagged "preference", and say so in the summary.
- If the request is a specialist profile's job (see "Specialist Profiles" in your instructions), route it and hand it over, then put what came back in `answer`. If the profile or the router needs something from the owner, put those questions in `questions`.
