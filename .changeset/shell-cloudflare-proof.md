---
'@modern-js/ultramodern-create': patch
---

fix: Let the Cloudflare deployment proof pass for shells. Only apps that expose modules publish a browser Module Federation manifest, so the proof, the performance check and the generated topology now expect one only from those apps.

fix: Cloudflare 部署验证现在可用于 shell。只有导出模块的应用才会发布浏览器端 Module Federation manifest，因此部署验证、性能检查和生成的拓扑仅对这些应用要求该文件。
