import { createApp } from "vue";
import App from "./App.vue";
// Bundled driver.js stylesheet (same-origin app.css under the strict
// panel CSP — see web/src/lib/guide.ts). Imported first so style.css
// theme overrides win on equal specificity.
import "driver.js/dist/driver.css";
import "./style.css";

createApp(App).mount("#app");
