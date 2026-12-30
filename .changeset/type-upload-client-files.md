---
'@modern-js/bff-core': patch
---

Type an `Upload` API's client call as `{ files }`, the payload the generated upload client reads. It was typed as `{ formData }`, so correct calls failed type checking and accepted ones threw `no files`. The handler still receives the validated `formData`.
