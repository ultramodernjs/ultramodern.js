---
'@modern-js/ultramodern-app-tools': patch
---

Install the reviewed Redact sidecar `@bleedingdev/tanstack-redact@0.3.5`. An update no longer renders components whose elements did not change, so typing in a layout does not render the whole page below it. A `React.memo` component also no longer keeps old state after a suspended update.
