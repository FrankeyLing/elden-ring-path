"""Formal routing package.

Hard import boundary (contract §1): modules in this package may import the
workspace-root ``condition_contract`` and each other, but must never import
``server.py``, the browser page layer, the builders or ``data_maintenance``.
"""
