#!/usr/bin/env python3
"""A probe for an automation that watches deployments: one finding per site that needs somebody.

tjorch keeps the memory: a site gets one agent however often this runs, is forgotten when it is live
again, and comes back after a week if it is not. So the probe only says what is wrong right now. The
version is part of the key: when the next version fails as well, that is a new finding.
"""
import json
import sys
import urllib.request

sites = json.load(urllib.request.urlopen(sys.argv[1], timeout=30))  # an error here is a failed run, not "all is well"
for site in sites:
    key = f"{site['name']}:v{site['latest']}"
    if site.get("failed"):
        print(json.dumps({"key": f"failed:{key}", "title": f"{site['name']}: deployment failed", "body": site["error"]}))
    elif site["live"] != site["latest"]:
        # Deployments take a while; only one that has been under way for six hours is stuck.
        print(json.dumps({"key": f"stuck:{key}", "title": f"{site['name']} is not on version {site['latest']}", "body": f"live is {site['live']}", "settleMinutes": 360}))
