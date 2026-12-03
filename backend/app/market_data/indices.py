"""The indices the app shows, addressed by their SAHI instrument ids (the IDX rows of SAHI's scrip master; exchange tokens 26000, 26009,
1, 26037, 26074 and 26017). Shared by the market API, the live pipeline and the analytics."""

# (key, display name, exchange, SAHI instrument id)
INDICES = [
    ("NIFTY50", "NIFTY 50", "NSE", "10854"),
    ("BANKNIFTY", "BANK NIFTY", "NSE", "10829"),
    ("SENSEX", "SENSEX", "BSE", "736320"),
    ("FINNIFTY", "FIN NIFTY", "NSE", "10811"),
    ("MIDCPNIFTY", "MIDCAP NIFTY", "NSE", "11266"),
]
INDIA_VIX = ("NSE", "10485")
INDEX_BY_KEY = {k: (n, e, t) for k, n, e, t in INDICES}
# (exchange, id) -> name, for naming index ticks
INDEX_TOKENS = {(e, t): k for k, _n, e, t in INDICES} | {INDIA_VIX: "INDIAVIX"}
