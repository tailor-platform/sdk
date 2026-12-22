---
"@tailor-platform/sdk": patch
---

Fix `tailor deploy` leaving an auth connection with a client secret the config no longer declares. When a deploy sent a connection's new `clientSecret` and then failed or was interrupted, and the config went back to the previous secret, later deploys reported the connection as unchanged while the Platform kept the other secret. The next deploy after such a failure now sends the declared secret again.
