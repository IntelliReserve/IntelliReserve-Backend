// Optional PM2 process definitions for the local Python services on Linux/macOS
// (Windows users: use Start-IntelliReserve.bat instead).
//   npx pm2 start ecosystem.config.js
// Requires the virtual environments described in SETUP.md. Services bind to 127.0.0.1.
module.exports = {
  apps: [
    { name: "ollama", script: "ollama", args: "serve" },
    { name: "intellireserve-forecast", script: "ai/routes/ai_routes.py", interpreter: ".venv/bin/python" },
    { name: "intellireserve-assistant", script: "chat_api/main.py", interpreter: "chat_api/.venv/bin/python" }
  ]
};
