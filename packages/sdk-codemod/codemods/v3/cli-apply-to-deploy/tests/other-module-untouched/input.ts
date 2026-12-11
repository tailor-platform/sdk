import { apply, type ApplyOptions } from "./deploy-helpers";
import { deploy } from "@tailor-platform/sdk/cli";

const options: ApplyOptions = {};
apply(options);
Reflect.apply(deploy, undefined, [options]);
deploy.apply(undefined, [options]);
