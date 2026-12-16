Formulate modular technical architecture and strict interface contracts for:
Title: {{title}}
Target Directory: {{targetDirectory}}
PRD Summary: {{prdSummary}}
User stories:
{{prdUserStories}}
Acceptance criteria the engineer will be held to:
{{prdAcceptanceCriteria}}
{{lessons}}
{{failures}}

If the task asks you to audit existing code or assess its risk, also give `verdict` (ok, conditions or block) and, for conditions or block, `findings`: one actionable instruction per finding (what is wrong, in which file, and the fix). The pipeline then has an engineer fix them and asks you to audit the result. For a design, leave both out.
{{reauditNote}}
{{reauditFiles}}
{{reauditFindings}}
