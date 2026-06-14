import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App.jsx";

// Persistence is plain localStorage (see sget/sset/sdel in App.jsx). The old
// window.storage shim for the claude.ai artifact runtime is gone — it lacked a
// delete, which is why the refresh's cache-bust no-op'd.

// Note: not wrapping in StrictMode on purpose — its double-invoked effects
// would fire two feed generations on first load in dev.
createRoot(document.getElementById("root")).render(<App />);
