---
"@tailor-platform/sdk": patch
---

Moving a custom domain between two static websites of one workspace no longer plans to withdraw the offer in the deploy that accepts it. The plan of that deploy listed the domain under both `CustomDomains` and `CustomDomainTransfers`, and the deploy asked the Platform to cancel the offer right after the receiving site had taken the domain. Only the site that made an offer withdraws it now, by changing its entry back to a plain string.
