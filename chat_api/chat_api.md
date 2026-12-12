# Assistant service

Setup, configuration and tests for this service are in `../SETUP.md` (section "Assistant service") and its design is in `../docs/ARCHITECTURE.md` (section "Assistant").

In short: create `chat_api/.venv`, install `chat_api/requirements.txt`, optionally `ollama pull tinyllama`, then run `python chat_api/main.py` (listens on 127.0.0.1:8001). On Windows the launcher (`Start-IntelliReserve.bat`) does this for you.
