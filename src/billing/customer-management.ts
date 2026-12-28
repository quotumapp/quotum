import { z } from "zod";
import { decimalDigitsQuery, storableDateTimeSchema } from "../shared/input-bounds";
import { billingProviders, subscriptionStatuses } from "./types";

const key = z.string().trim().min(1).max(200);
const version = z.number().int().positive();
const metadata = z.record(z.string().min(1).max(120), z.unknown());
export const contact = z
	.object({
		name: key.nullable().optional(),
		email: z.email().max(320).nullable().optional(),
		metadata: metadata.optional(),
	})
	.strict();
const edits = {
	version,
	metadata: metadata.optional(),
	removeMetadata: z.array(key).max(100).optional(),
	replaceMetadata: z.boolean().optional(),
};
export const profileEdit = contact
	.extend(edits)
	.strict()
	.refine(
		(input) =>
			input.name !== undefined ||
			input.email !== undefined ||
			input.metadata !== undefined ||
			input.replaceMetadata ||
			input.removeMetadata?.length,
		"Provide a profile change",
	);
export const preferences = z
	.object({
		netTermsDays: z.number().int().min(1).max(365).optional(),
		invoiceTemplateId: key.optional(),
	})
	.strict();
export const preferenceEdit = z.object({ version, preferences }).strict();
export const directoryQuery = z
	.object({
		q: z.string().trim().min(1).max(128).optional(),
		planKey: key.optional(),
		status: z.enum(subscriptionStatuses).optional(),
		provider: z.enum(billingProviders).optional(),
		from: storableDateTimeSchema().optional(),
		to: storableDateTimeSchema().optional(),
		sort: z.enum(["newest", "oldest"]).default("newest"),
		cursor: z.string().max(512).optional(),
		limit: decimalDigitsQuery(z.coerce.number().int().positive().max(100).default(25)),
	})
	.strict();
export const customerProfile = z.object({
	id: z.uuid(),
	billingAccountId: key,
	name: z.string().nullable(),
	email: z.string().nullable(),
	metadata: z.record(z.string(), z.unknown()),
	version,
	createdAt: z.string(),
	updatedAt: z.string(),
});
export const directoryItem = customerProfile.omit({ metadata: true }).extend({
	plans: z.array(
		z.object({
			planKey: z.string().nullable(),
			provider: z.string().nullable(),
			status: z.string(),
		}),
	),
	providers: z.array(z.string()),
});
export const directoryPage = z.object({
	items: z.array(directoryItem),
	nextCursor: z.string().nullable(),
});
export const entityEdit = z.discriminatedUnion("action", [
	z
		.object({
			...edits,
			action: z.literal("update"),
			kind: z.string().trim().min(1).max(120).optional(),
		})
		.strict(),
	z.object({ version, action: z.literal("archive") }).strict(),
	z.object({ version, action: z.literal("restore") }).strict(),
]);
export const entityQuery = z
	.object({ includeArchived: z.enum(["true", "false"]).optional() })
	.strict();
export const managedEntity = z.object({
	id: z.string(),
	externalId: key,
	kind: key,
	metadata: z.record(z.string(), z.unknown()),
	version,
	createdAt: z.string(),
	updatedAt: z.string(),
	archivedAt: z.string().nullable(),
});
export type Contact = z.infer<typeof contact>;
export type ProfileEdit = z.infer<typeof profileEdit>;
export type InvoicePreferences = z.infer<typeof preferences>;
export type EntityEdit = z.infer<typeof entityEdit>;
export type DirectoryQuery = z.infer<typeof directoryQuery>;
export type Profile = z.infer<typeof customerProfile>;
export type DirectoryItem = z.infer<typeof directoryItem>;
export type ManagedEntity = z.infer<typeof managedEntity>;
