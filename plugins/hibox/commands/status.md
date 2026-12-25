---
description: What HiBox can serve right now and what this key has left
---

Call the `hibox_status` and `hibox_my_usage` tools of the `hibox` server, then answer in at most
six short lines:

1. Whether HiBox can serve requests, and how many accounts are ready out of how many.
2. Each provider's pooled quota that is over half used, with its next reset.
3. Each of this key's limits: used of limit, percent, and when it resets. Say so if one is spent.
4. The last error of this key's requests, if there is one, in a few words.

Give times in the local time zone. If a tool is missing or refuses, say which and why, and
do not guess the numbers.
