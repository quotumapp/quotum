import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { BillingError } from "../../billing/errors";
import { paymentSetupNotFound } from "../../billing/payment-setup";
import { type BuyerStore, changedSetup, setupKeyConflict } from "../../db/repository/buyer-billing";
import {
	createPaymentSetup,
	type PaymentSetupContext,
	type PaymentSetupRequestParameters,
} from "./payment-setup";

export type MethodCommand = { account: string; actor: string } & (
	| { kind: "summary" | "current" }
	| { kind: "preview"; currency: string }
	| { kind: "confirm"; currency: string; reviewFingerprint: string; key: string }
	| { kind: "get" | "resume"; id: string }
);

interface MethodContext {
	store: BuyerStore;
	identity: string | null;
	parameters: (currency: string) => PaymentSetupRequestParameters;
	customer: () => Promise<string>;
	readCustomer: (id: string) => Promise<unknown>;
	subscriptions: (id: string) => Promise<Record<string, unknown>[]>;
	setup: () => Promise<PaymentSetupContext>;
}

const remoteId = z.union([
	z.string().min(1),
	z.object({ id: z.string().min(1) }).transform((o) => o.id),
]);
const defaultMethod = z.object({
	id: z.string().min(1),
	customer: remoteId,
	type: z.string(),
	card: z
		.object({
			brand: z.string(),
			last4: z.string().regex(/^\d{4}$/),
			exp_month: z.number().int().min(1).max(12),
			exp_year: z.number().int(),
		})
		.nullish(),
});
const stripeCustomer = z.object({
	id: z.string(),
	deleted: z.literal(false).optional(),
	livemode: z.boolean(),
	default_source: remoteId.nullish(),
	invoice_settings: z.object({ default_payment_method: defaultMethod.nullable() }),
});
const subscription = z.object({
	id: z.string().min(1),
	livemode: z.boolean(),
	customer: remoteId,
	status: z.string(),
	default_payment_method: remoteId.nullish(),
	default_source: remoteId.nullish(),
});
function missingEvidence(): never {
	throw new BillingError(
		"Payment method details could not be verified",
		"PAYMENT_METHOD_UNAVAILABLE",
		503,
	);
}
async function details(c: MethodContext, owner: Awaited<ReturnType<BuyerStore["owner"]>>) {
	const external = owner.external;
	if (!external) return { card: null, method: null, overrides: [], overrideCount: 0 };
	const parsed = stripeCustomer.safeParse(await c.readCustomer(external));
	if (!parsed.success || parsed.data.id !== external || parsed.data.livemode !== c.store.livemode)
		missingEvidence();
	const method = parsed.data.invoice_settings.default_payment_method;
	if (method && method.customer !== external) missingEvidence();
	const card = method?.type === "card" ? method.card : null;
	if (method?.type === "card" && !card) missingEvidence();
	const subs = await c.subscriptions(external);
	const pinned = new Set<string>();
	for (const item of subs) {
		const sub = subscription.safeParse(item);
		if (!sub.success || sub.data.customer !== external || sub.data.livemode !== c.store.livemode)
			missingEvidence();
		if (
			!["canceled", "incomplete_expired"].includes(sub.data.status) &&
			(sub.data.default_payment_method || sub.data.default_source)
		)
			pinned.add(sub.data.id);
	}
	const local = await c.store.subscriptions(owner.id, c.identity);
	return {
		method: method?.id ?? parsed.data.default_source ?? null,
		card: card
			? { brand: card.brand, last4: card.last4, expMonth: card.exp_month, expYear: card.exp_year }
			: null,
		overrides: local
			.filter((s) => pinned.has(s.external))
			.map((s) => ({ subscriptionId: s.subscriptionId, planKey: s.planKey })),
		overrideCount: pinned.size,
	};
}

type Row = NonNullable<Awaited<ReturnType<BuyerStore["setup"]>>>;
function receipt(row: Row, showLink: boolean) {
	if (row.link) {
		const link = URL.parse(row.link);
		if (!link || link.protocol !== "https:" || link.username || link.password) missingEvidence();
	}
	return {
		id: row.id,
		status: row.status,
		expiresAt: new Date(row.expires_at).toISOString(),
		card: row.card,
		canResume: !!row.link,
		url: showLink ? row.link : null,
	};
}

export async function managePaymentMethod(c: MethodContext, cmd: MethodCommand) {
	const { store, identity } = c;
	const { account, actor } = cmd;
	const permission = await store.permission("payment_methods");
	const owner = await store.owner(account, identity);
	async function checkConnection(customer: string | null) {
		const actual = await store.owner(account, identity);
		if (
			actual.id !== owner.id ||
			actual.external !== customer ||
			(await store.permission("payment_methods")) !== permission
		)
			changedSetup();
	}
	async function read(selector: Parameters<BuyerStore["setup"]>[1]) {
		const row = await store.setup(owner.id, selector, actor);
		if (!row || row.provider_account_id !== identity || row.provider_customer_id !== owner.external)
			throw paymentSetupNotFound();
		await checkConnection(owner.external);
		return row;
	}
	if (cmd.kind === "current") {
		const row = await store.setup(owner.id, { current: true }, actor);
		if (!row || row.provider_account_id !== identity || row.provider_customer_id !== owner.external)
			return null;
		await checkConnection(owner.external);
		return receipt(row, false);
	}
	if (cmd.kind === "get" || cmd.kind === "resume")
		return receipt(await read({ id: cmd.id }), cmd.kind === "resume");
	if (cmd.kind === "confirm") {
		const replay = await store.setup(owner.id, { key: cmd.key }, actor);
		if (replay) {
			if (replay.buyer_review !== cmd.reviewFingerprint || replay.currency !== cmd.currency)
				setupKeyConflict();
			return receipt(await read({ id: replay.id }), true);
		}
	}
	const { method, ...view } = await details(c, owner);
	await checkConnection(owner.external);
	const summary = { ...view, hasDefault: method !== null };
	if (!("currency" in cmd)) return summary;
	const parameters = c.parameters(cmd.currency);
	// A review identifies exactly the account, buyer, payment default and exceptions the page displayed.
	const terms = JSON.stringify({ parameters, actor, owner, method, permission, summary });
	// Allow the previous ten-minute window too, so no review expires at a clock boundary.
	const window = Math.floor(Date.now() / 600_000);
	const review = (period: number) =>
		createHash("sha256").update(String(period)).update(terms).digest("hex");
	const reviewFingerprint = review(window);
	if (cmd.kind === "preview") return { ...summary, reviewFingerprint, currency: cmd.currency };
	if (reviewFingerprint !== cmd.reviewFingerprint && review(window - 1) !== cmd.reviewFingerprint)
		changedSetup();
	const customer = owner.external ?? (await c.customer());
	const previewToken = randomUUID();
	const created = await createPaymentSetup(await c.setup(), {
		parameters,
		previewToken,
		providerCustomerId: customer,
		providerIdempotencyKey: "quotum:buyer-setup:" + previewToken,
		buyer: { actor, key: cmd.key, review: reviewFingerprint, customerId: owner.id, permission },
	});
	await checkConnection(customer);
	const row = await store.setup(owner.id, { id: created.setupId }, actor);
	if (!row || row.provider_customer_id !== customer || row.provider_account_id !== identity)
		throw paymentSetupNotFound();
	return receipt(row, true);
}
