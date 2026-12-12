import os
import sys

CHAT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if CHAT_DIR not in sys.path:
    sys.path.insert(0, CHAT_DIR)
