import cli = require("@tailor-platform/sdk/cli");

await cli.deploy({ yes: true, noCache: true });
const options: cli.DeployOptions = { noValidate: false };
