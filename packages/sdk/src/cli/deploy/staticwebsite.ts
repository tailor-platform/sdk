import { type MessageInitShape } from "@bufbuild/protobuf";
import {
  type AddCustomDomainRequestSchema,
  type CancelCustomDomainTransferRequestSchema,
  type CreateStaticWebsiteRequestSchema,
  type DeleteStaticWebsiteRequestSchema,
  type RemoveCustomDomainRequestSchema,
  type RequestCustomDomainTransferRequestSchema,
  UpdateStaticWebsiteRequestSchema,
} from "@tailor-platform/tailor-proto/staticwebsite_pb";
import {
  CustomDomainStatus,
  CustomDomainTransferStatus,
} from "@tailor-platform/tailor-proto/staticwebsite_resource_pb";
import { CLIError } from "#/cli/errors/errors";
import { fetchAllTolerant, getOrNull, type OperatorClient } from "#/cli/platform/client";
import { createChangeSet } from "./change-set";
import { defineRequestComparison, isRequestUnchanged } from "./compare";
import { diffKeyed, labeledResourceChecks } from "./keyed-diff";
import {
  buildMetaRequest,
  isOwnedBy,
  labelRefreshOf,
  ownsOrTakesOver,
  type MetadataLabelWrite,
  resourceTrn,
  writeLabelRefreshes,
  writeMetadataLabels,
} from "./label";
import { createOwnershipTracker, fetchExistingResourcesWithLabels } from "./owned-resource";
import { reportDeployProgress } from "./progress";
import type { ApplyPhase, PlanContext } from "#/cli/deploy/types";
import type { CustomDomainTransfer } from "@tailor-platform/tailor-proto/staticwebsite_resource_pb";

/**
 * Apply static website changes for the given phase.
 * @param client - Operator client instance
 * @param result - Planned static website changes
 * @param phase - Apply phase
 * @returns Promise that resolves when static websites are applied
 */
export async function applyStaticWebsite(
  client: OperatorClient,
  result: Awaited<ReturnType<typeof planStaticWebsite>>,
  phase: Extract<ApplyPhase, "create-update" | "delete"> = "create-update",
) {
  const { changeSet, customDomainChangeSet, customDomainTransferChangeSet } = result;
  if (phase === "create-update") {
    // StaticWebsites
    await Promise.all([
      ...changeSet.creates.map(async (create) => {
        await client.createStaticWebsite(create.request);
        await writeMetadataLabels(client, create.metaRequest);
      }),
      ...changeSet.updates.map(async (update) => {
        await client.updateStaticWebsite(update.request);
        await writeMetadataLabels(client, update.metaRequest);
      }),
      ...writeLabelRefreshes(client, changeSet.unchanged),
    ]);
    // Custom domains. Adds may complete a transfer; adoptions only write labels.
    await Promise.all([
      ...customDomainChangeSet.creates.map(async (add) => {
        const { transfer } = await client.addCustomDomain(add.request);
        await writeMetadataLabels(client, add.metaRequest);
        if (transfer) {
          reportDeployProgress({
            type: "customDomainTransferred",
            domain: add.name,
            sourceWorkspaceId: transfer.sourceWorkspaceId,
          });
        }
      }),
      ...customDomainChangeSet.updates.map((adopt) =>
        writeMetadataLabels(client, adopt.metaRequest),
      ),
      ...writeLabelRefreshes(client, customDomainChangeSet.unchanged),
    ]);
    await Promise.all(
      customDomainChangeSet.deletes.map((del) => client.removeCustomDomain(del.request)),
    );
    // A retargeted domain's old offer must be withdrawn before the new one opens.
    await Promise.all(
      customDomainTransferChangeSet.deletes.map((cancel) =>
        client.cancelCustomDomainTransfer(cancel.request),
      ),
    );
    await Promise.all(
      customDomainTransferChangeSet.creates.map((request) =>
        client.requestCustomDomainTransfer(request.request),
      ),
    );
  } else {
    // Delete in reverse order of dependencies
    // StaticWebsites
    await Promise.all(changeSet.deletes.map((del) => client.deleteStaticWebsite(del.request)));
  }
}

type CreateStaticWebsite = {
  name: string;
  request: MessageInitShape<typeof CreateStaticWebsiteRequestSchema>;
  metaRequest: MetadataLabelWrite;
};

type UpdateStaticWebsite = {
  name: string;
  request: MessageInitShape<typeof UpdateStaticWebsiteRequestSchema>;
  metaRequest: MetadataLabelWrite;
};

type DeleteStaticWebsite = {
  name: string;
  request: MessageInitShape<typeof DeleteStaticWebsiteRequestSchema>;
};

type AddCustomDomainEntry = {
  name: string;
  request: MessageInitShape<typeof AddCustomDomainRequestSchema>;
  metaRequest: MetadataLabelWrite;
};

type RemoveCustomDomainEntry = {
  name: string;
  request: MessageInitShape<typeof RemoveCustomDomainRequestSchema>;
};

/**
 * An existing custom domain this application takes ownership of. The domain
 * itself is unchanged; only its metadata labels are written.
 */
type AdoptCustomDomainEntry = {
  name: string;
  metaRequest: MetadataLabelWrite;
  details?: readonly string[] | undefined;
};

type RequestCustomDomainTransferEntry = {
  name: string;
  staticWebsiteName: string;
  request: MessageInitShape<typeof RequestCustomDomainTransferRequestSchema>;
  details?: readonly string[] | undefined;
};

type CancelCustomDomainTransferEntry = {
  name: string;
  staticWebsiteName: string;
  request: MessageInitShape<typeof CancelCustomDomainTransferRequestSchema>;
  details?: readonly string[] | undefined;
};

/** A custom domain declared in config, with its transfer intent when it has one. */
type DesiredCustomDomain = {
  domain: string;
  transferToWorkspaceId?: string | undefined;
};

/** Why a custom domain produced no change in this plan. */
export type CustomDomainNoteKind = "transfer-pending" | "transfer-completed";

/**
 * A plan-time remark about a custom domain that produced no change. Change-set
 * `details` only render for items in creates/deletes/updates/replaces, so a row
 * that plans nothing needs its own channel to reach the user.
 */
export type CustomDomainNote = {
  kind: CustomDomainNoteKind;
  staticWebsiteName: string;
  domain: string;
  message: string;
};

type DesiredStaticWebsite = {
  name: string;
  request: MessageInitShape<typeof CreateStaticWebsiteRequestSchema> &
    MessageInitShape<typeof UpdateStaticWebsiteRequestSchema>;
  metaRequest: MetadataLabelWrite;
};

const staticWebsiteComparison = defineRequestComparison({
  schema: UpdateStaticWebsiteRequestSchema,
  excluded: ["workspaceId"],
  normalize: (request) => {
    if (!request.staticwebsite) return;
    // The platform assigns the URL.
    request.staticwebsite.url = "";
    request.staticwebsite.allowedIpAddresses.sort();
  },
});

function customDomainTrn(workspaceId: string, websiteName: string, domain: string) {
  return `trn:v1:workspace:${workspaceId}:staticwebsite:${websiteName}:custom_domain:${domain}`;
}

const TRANSFER_STATUS_WORDS: Partial<Record<CustomDomainTransferStatus, string>> = {
  [CustomDomainTransferStatus.COMPLETED]: "completed",
  [CustomDomainTransferStatus.CANCELLED]: "was cancelled",
  [CustomDomainTransferStatus.EXPIRED]: "expired",
};

function describePreviousTransfer(transfer: CustomDomainTransfer): string {
  const word = TRANSFER_STATUS_WORDS[transfer.status] ?? "ended";
  return `a previous transfer to workspace ${transfer.targetWorkspaceId} ${word}`;
}

/** The planned static website deletions and the offers this workspace has open. */
export interface StaticWebsiteDeleteCheck {
  changeSet: { deletes: ReadonlyArray<{ name: string }> };
  customDomainLiveOffers: ReadonlyMap<string, CustomDomainTransfer>;
}

/**
 * Reject deleting a static website while one of its custom domains is offered.
 *
 * An offer names the site it came from, so this needs no extra read — which is
 * what makes it work for a site dropped from the config, whose domains are
 * never listed, and under `tailor remove`, where none are.
 *
 * Call this only once the planned deletions are final: `deploy` drops deletes
 * that another config in the same run still claims, and a site moved between
 * configs must not be refused over an offer it keeps.
 * @param plan - Planned static website changes to check
 */
export function assertStaticWebsiteDeletesNotOffered(plan: StaticWebsiteDeleteCheck): void {
  const offers = [...plan.customDomainLiveOffers.values()];
  for (const del of plan.changeSet.deletes) {
    const offer = offers.find((transfer) => transfer.sourceStaticWebsiteName === del.name);
    if (offer) {
      throw CLIError({
        code: "STATIC_WEBSITE_TRANSFER_IN_FLIGHT",
        message: `Static website "${del.name}" cannot be deleted: its custom domain "${offer.domain}" is offered to workspace ${offer.targetWorkspaceId}.`,
        suggestion: "Cancel the pending transfer before deleting the static website.",
        details:
          "The platform refuses to delete a static website while one of its custom domains is still offered. Changing the entry back to a plain string and deploying cancels the offer.",
        context: {
          resourceType: "staticwebsite",
          staticWebsiteName: del.name,
          domain: offer.domain,
          targetWorkspaceId: offer.targetWorkspaceId,
        },
      });
    }
  }
}

/**
 * Static website names expected to exist after this deploy run.
 * @param context - Planning context
 * @returns Names from the deploy-run scope when set, otherwise the application's own websites
 */
export function expectedLocalStaticWebsiteNames(context: PlanContext): ReadonlySet<string> {
  return (
    context.expectedLocalStaticWebsiteNames ??
    new Set(context.application.staticWebsiteServices.map((website) => website.name))
  );
}

/**
 * Plan static website changes based on current and desired state.
 * @param context - Planning context
 * @returns Planned changes
 */
export async function planStaticWebsite(context: PlanContext) {
  const { client, workspaceId, application, owner, forRemoval } = context;
  const changeSet = createChangeSet<CreateStaticWebsite, UpdateStaticWebsite, DeleteStaticWebsite>(
    "StaticWebsites",
  );
  const customDomainChangeSet = createChangeSet<
    AddCustomDomainEntry,
    AdoptCustomDomainEntry,
    RemoveCustomDomainEntry
  >("CustomDomains");
  const customDomainTransferChangeSet = createChangeSet<
    RequestCustomDomainTransferEntry,
    never,
    CancelCustomDomainTransferEntry
  >("CustomDomainTransfers");
  const customDomainNotes: CustomDomainNote[] = [];
  const ownership = createOwnershipTracker(owner);

  const existingWebsites = await fetchExistingResourcesWithLabels({
    client,
    fetchPage: async (pageToken, pageSize) => {
      const { staticwebsites, nextPageToken } = await client.listStaticWebsites({
        workspaceId,
        pageToken,
        pageSize,
      });
      return [staticwebsites, nextPageToken];
    },
    getName: (resource) => resource.name,
    getTrn: (name) => resourceTrn(workspaceId, "staticwebsite", name),
  });

  const staticWebsiteServices = forRemoval ? [] : application.staticWebsiteServices;
  const desired: DesiredStaticWebsite[] = [];
  for (const config of staticWebsiteServices) {
    const name = config.name;
    const metaRequest = await buildMetaRequest({
      trn: resourceTrn(workspaceId, "staticwebsite", name),
      owner,
    });
    desired.push({
      name,
      request: {
        workspaceId,
        staticwebsite: {
          name,
          description: config.description || "",
          allowedIpAddresses: config.allowedIpAddresses || [],
        },
      },
      metaRequest,
    });
  }
  await diffKeyed({
    changeSet,
    desired,
    existing: Object.entries(existingWebsites),
    keyOf: (website) => website.name,
    ...labeledResourceChecks(ownership, "staticwebsite"),
    isConfigUnchanged: (website, existing) =>
      isRequestUnchanged(staticWebsiteComparison, website.request, {
        staticwebsite: existing.resource,
      }),
    create: ({ name, request, metaRequest }) => ({ name, request, metaRequest }),
    update: ({ name, request, metaRequest }) => ({ name, request, metaRequest }),
    unchanged: ({ name }) => ({ name }),
    delete: (name) => ({ name, request: { workspaceId, name } }),
  });

  const removesDomain = (labels: Record<string, string> | undefined, domain: string) =>
    owner.kind === "workspace"
      ? ownership.ownsRemaining(labels, {
          resourceType: "staticwebsite.custom_domain",
          resourceName: domain,
        })
      : isOwnedBy(labels, owner);
  const ownedWebsiteNames = new Set(
    staticWebsiteServices
      .filter(({ name }) => {
        const existing = existingWebsites[name];
        return !existing || ownsOrTakesOver(existing.allLabels, owner);
      })
      .map(({ name }) => name),
  );

  // Plan custom domain changes for owned websites
  const desiredDomainsByWebsite = new Map<string, Map<string, DesiredCustomDomain>>();
  for (const service of staticWebsiteServices) {
    if (service.customDomains !== undefined && ownedWebsiteNames.has(service.name)) {
      desiredDomainsByWebsite.set(
        service.name,
        new Map(
          service.customDomains.map((entry) => {
            const desired: DesiredCustomDomain =
              typeof entry === "string"
                ? { domain: entry }
                : { domain: entry.domain, transferToWorkspaceId: entry.transferTo.workspaceId };
            return [desired.domain, desired];
          }),
        ),
      );
    }
  }

  // Fetch existing custom domains and their labels for owned websites that already exist
  type ExistingDomainInfo = {
    domain: string;
    status: CustomDomainStatus;
    allLabels: Record<string, string> | undefined;
  };
  const existingDomainsByWebsite = new Map<string, ExistingDomainInfo[]>();
  const websitesToFetchDomains = [...ownedWebsiteNames].filter(
    (name) => !changeSet.creates.some((c) => c.name === name),
  );
  const fetchExistingDomains = Promise.all(
    websitesToFetchDomains.map(async (name) => {
      // Only the list is tolerant of NotFound: wrapping the metadata reads too
      // would drop a whole site's domains — and so its adoptions and conflicts —
      // on one missing label record.
      const customDomains = await getOrNull(async () => {
        const { customDomains: domains } = await client.listCustomDomains({
          workspaceId,
          staticWebsiteName: name,
        });
        return domains;
      });
      if (!customDomains) {
        return;
      }
      const domainsWithLabels = await Promise.all(
        customDomains.map(async (d) => {
          const { metadata } = await client.getMetadata({
            trn: customDomainTrn(workspaceId, name, d.domain),
          });
          return { domain: d.domain, status: d.status, allLabels: metadata?.labels };
        }),
      );
      existingDomainsByWebsite.set(name, domainsWithLabels);
    }),
  );

  // Live offers this workspace made, read once. The RPC also returns offers made
  // *to* this workspace; cancelling one of those from the source lane would
  // withdraw someone else's offer, so filter to our own.
  const fetchLiveOffers =
    desiredDomainsByWebsite.size > 0 || changeSet.deletes.length > 0
      ? fetchAllTolerant<CustomDomainTransfer>(async (pageToken, pageSize) => {
          const { transfers, nextPageToken } = await client.listCustomDomainTransfers({
            workspaceId,
            status: CustomDomainTransferStatus.PENDING,
            pageToken,
            pageSize,
          });
          return [transfers, nextPageToken];
        })
      : Promise.resolve<CustomDomainTransfer[]>([]);

  const [, liveOffers] = await Promise.all([fetchExistingDomains, fetchLiveOffers]);
  const ownLiveOffers = liveOffers.filter((transfer) => transfer.sourceWorkspaceId === workspaceId);
  const liveOffersByDomain = new Map(ownLiveOffers.map((transfer) => [transfer.domain, transfer]));

  // For each transfer intent with no live offer, the domain's latest record.
  // It never suppresses a request; it only explains what happened last time.
  const intentsNeedingHistory = new Set<string>();
  for (const [name, entries] of desiredDomainsByWebsite) {
    for (const entry of entries.values()) {
      if (
        entry.transferToWorkspaceId !== undefined &&
        liveOffersByDomain.get(entry.domain)?.sourceStaticWebsiteName !== name
      ) {
        intentsNeedingHistory.add(entry.domain);
      }
    }
  }
  const latestTransferByDomain = new Map<string, CustomDomainTransfer>();
  await Promise.all(
    [...intentsNeedingHistory].map(async (domain) => {
      const result = await getOrNull(() => client.getCustomDomainTransfer({ workspaceId, domain }));
      if (result?.transfer) {
        latestTransferByDomain.set(domain, result.transfer);
      }
    }),
  );

  // Diff custom domains for each owned website
  for (const name of ownedWebsiteNames) {
    const desiredEntries =
      desiredDomainsByWebsite.get(name) ?? new Map<string, DesiredCustomDomain>();
    const existingDomains = existingDomainsByWebsite.get(name) ?? [];
    const existingByDomain = new Map(existingDomains.map((d) => [d.domain, d]));

    // Presence: create what is missing, adopt what we do not own yet.
    for (const [domain, entry] of desiredEntries) {
      const existing = existingByDomain.get(domain);

      if (existing?.status === CustomDomainStatus.REMOVING) {
        throw CLIError({
          code: "CUSTOM_DOMAIN_REMOVING",
          message: `Custom domain "${domain}" on static website "${name}" is being removed.`,
          suggestion:
            "Delete this entry, or wait for the removal to finish and deploy again to re-add it.",
          details:
            "A domain reaches this state when it is removed outside the SDK. The platform refuses to re-add, offer or accept it until the removal completes.",
          context: {
            resourceType: "staticwebsite.custom_domain",
            staticWebsiteName: name,
            domain,
          },
        });
      }

      if (!existing) {
        // A transfer intent never adds the domain: it offers one this site holds.
        if (entry.transferToWorkspaceId !== undefined) {
          continue;
        }
        const metaRequest = await buildMetaRequest({
          trn: customDomainTrn(workspaceId, name, domain),
          owner,
        });
        customDomainChangeSet.creates.push({
          name: domain,
          request: { workspaceId, staticWebsiteName: name, domain },
          metaRequest,
        });
        continue;
      }

      const owned = ownership.ownsDesired(existing.allLabels, {
        resourceType: "staticwebsite.custom_domain",
        resourceName: domain,
      });
      const metaRequest = await buildMetaRequest({
        trn: customDomainTrn(workspaceId, name, domain),
        owner,
      });
      if (owned) {
        customDomainChangeSet.unchanged.push({
          name: domain,
          ...labelRefreshOf(existing.allLabels, metaRequest),
        });
      } else {
        customDomainChangeSet.updates.push({
          name: domain,
          metaRequest,
          details: ["takes SDK ownership; the domain itself is unchanged"],
        });
      }
    }

    // Only remove SDK-owned domains not in desired if customDomains is explicitly
    // specified. Cancels below are emitted only for domains that *are* desired, so
    // a removal and a cancel can never name the same domain.
    if (desiredDomainsByWebsite.has(name)) {
      for (const { domain, allLabels } of existingDomains) {
        if (!desiredEntries.has(domain) && removesDomain(allLabels, domain)) {
          customDomainChangeSet.deletes.push({
            name: domain,
            request: { workspaceId, domain },
          });
        }
      }
    }

    // Transfers, decided presence-first.
    for (const [domain, entry] of desiredEntries) {
      const existing = existingByDomain.get(domain);
      const liveOffer = liveOffersByDomain.get(domain);
      const offer = liveOffer?.sourceStaticWebsiteName === name ? liveOffer : undefined;
      const target = entry.transferToWorkspaceId;

      if (target === undefined) {
        // Reverted to a plain string: withdraw the offer, keep the domain.
        if (offer) {
          customDomainTransferChangeSet.deletes.push({
            name: domain,
            staticWebsiteName: name,
            request: { workspaceId, domain },
            details: [`withdraws the offer to workspace ${offer.targetWorkspaceId}`],
          });
        }
        continue;
      }

      if (!existing) {
        // Still offered, so the move is in flight rather than lost. The domain
        // list and the transfer list are separate reads and a lagging replica
        // can disagree about which happened first; trust the live offer.
        if (offer) {
          customDomainNotes.push({
            kind: "transfer-pending",
            staticWebsiteName: name,
            domain,
            message: `transfer to workspace ${offer.targetWorkspaceId} is pending`,
          });
          continue;
        }

        const latest = latestTransferByDomain.get(domain);
        if (
          latest?.status === CustomDomainTransferStatus.COMPLETED &&
          latest.sourceWorkspaceId === workspaceId &&
          latest.sourceStaticWebsiteName === name
        ) {
          customDomainNotes.push({
            kind: "transfer-completed",
            staticWebsiteName: name,
            domain,
            message: `transfer to workspace ${latest.targetWorkspaceId} completed — remove this entry`,
          });
          continue;
        }

        throw CLIError({
          code: "CUSTOM_DOMAIN_TRANSFER_INCOMPLETE",
          message: `Custom domain "${domain}" is not on static website "${name}", and no transfer from this site completed it.`,
          suggestion: "Remove this entry, or correct the domain it names.",
          details:
            "This happens when the domain was removed outside the SDK, or when the entry names a domain this static website never held.",
          context: {
            resourceType: "staticwebsite.custom_domain",
            staticWebsiteName: name,
            domain,
          },
        });
      }

      if (offer && offer.targetWorkspaceId === target) {
        // A live offer is never extended. requestPurgedAt reports how far the
        // platform has prepared the offer; all the reader needs is whether the
        // receiving site can act on it.
        customDomainNotes.push({
          kind: "transfer-pending",
          staticWebsiteName: name,
          domain,
          message: offer.requestPurgedAt
            ? `transfer to workspace ${target} is pending`
            : `transfer to workspace ${target} is pending; the receiving site cannot accept it yet`,
        });
        continue;
      }

      if (offer) {
        customDomainTransferChangeSet.deletes.push({
          name: domain,
          staticWebsiteName: name,
          request: { workspaceId, domain },
          details: [`withdraws the offer to workspace ${offer.targetWorkspaceId}`],
        });
      }

      const latest = latestTransferByDomain.get(domain);
      customDomainTransferChangeSet.creates.push({
        name: domain,
        staticWebsiteName: name,
        request: { workspaceId, domain, targetWorkspaceId: target },
        details: [
          `offers "${domain}" to workspace ${target}`,
          ...(offer ? [`replaces the offer to workspace ${offer.targetWorkspaceId}`] : []),
          ...(latest && !offer ? [describePreviousTransfer(latest)] : []),
        ],
      });
    }
  }

  return {
    changeSet,
    customDomainChangeSet,
    customDomainTransferChangeSet,
    customDomainNotes,
    customDomainLiveOffers: liveOffersByDomain,
    ...ownership.result,
  };
}
