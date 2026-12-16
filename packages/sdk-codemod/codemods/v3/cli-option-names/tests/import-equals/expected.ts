import cli = require("@tailor-platform/sdk/cli");

await cli.deploy({ confirm: () => true, cache: false });
const options: cli.DeployOptions = { validate: true };
