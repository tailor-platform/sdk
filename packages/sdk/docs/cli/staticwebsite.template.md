---
description: "Deploy static website files and manage static websites with the tailor CLI."
politty:
  index:
    title: "Static Website Commands"
    description: "Commands for managing and deploying static websites."
---

# Static Website Commands

Commands for managing and deploying static websites.

{{politty:command:staticwebsite:heading}}

{{politty:command:staticwebsite:description}}

{{politty:command:staticwebsite:usage}}

{{politty:command:staticwebsite:global-options-link}}

{{politty:command:staticwebsite:subcommands}}

{{politty:command:staticwebsite deploy}}

**Example:**

```bash
# Deploy a static website from the dist directory
tailor staticwebsite deploy --name my-website --dir ./dist

# Deploy with workspace ID
tailor staticwebsite deploy -n my-website -d ./dist -w ws_abc123
```

**Notes:**

- The deployment process uploads all files from the specified directory, except the OS metadata files `.DS_Store`, `Thumbs.db`, and `desktop.ini`
- Files are uploaded with appropriate MIME types based on file extensions
- Files without an extension, unsupported file types, or invalid files will be skipped with warnings
- The deployment URL is returned after successful deployment

{{politty:command:staticwebsite list}}

**Example:**

```bash
# List all static websites
tailor staticwebsite list

# List with JSON output
tailor staticwebsite list --json
```

{{politty:command:staticwebsite domain}}
{{politty:command:staticwebsite get}}

**Example:**

```bash
# Get details of a static website
tailor staticwebsite get my-website

# Get with JSON output
tailor staticwebsite get my-website --json
```
