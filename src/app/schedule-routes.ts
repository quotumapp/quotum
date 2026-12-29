import { z } from "zod";
import { requireIdempotencyKey } from "../billing/idempotency-key";
import { scheduleList, scheduleOperation, scheduleRecord } from "../billing/schedules";
import type { ScheduleRepository } from "../db/repository/schedules";
import { operationDetail } from "../shared/http";
import { accountParamsSchema } from "./contracts/usage-api";
import { privateProject, requireActor } from "./request-context";
import type { BillingElysia } from "./types";

export function registerScheduleRoutes(app: BillingElysia, schedules: ScheduleRepository) {
	app.get(
		"/v1/billing-accounts/:billingAccountId/subscription-schedules",
		async ({ project, params }) => {
			return {
				success: true,
				data: await schedules.scope(privateProject(project)).list(params.billingAccountId),
			};
		},
		{
			params: accountParamsSchema,
			detail: operationDetail({
				operationId: "listSubscriptionSchedules",
				credentialAccess: "read_only",
				tags: ["billing"],
				path: "/v1/billing-accounts/:billingAccountId/subscription-schedules",
				responses: { 200: z.object({ success: z.literal(true), data: scheduleList }) },
			}),
		},
	);
	app.get(
		"/v1/billing-accounts/:billingAccountId/subscription-schedules/:scheduleId",
		async ({ project, params }) => {
			return {
				success: true,
				data: await schedules
					.scope(privateProject(project))
					.detail(params.billingAccountId, params.scheduleId),
			};
		},
		{
			params: accountParamsSchema.extend({ scheduleId: z.uuid() }),
			detail: operationDetail({
				operationId: "getSubscriptionSchedule",
				credentialAccess: "read_only",
				tags: ["billing"],
				path: "/v1/billing-accounts/:billingAccountId/subscription-schedules/:scheduleId",
				responses: { 200: z.object({ success: z.literal(true), data: scheduleRecord }) },
			}),
		},
	);
	app.get(
		"/v1/billing-accounts/:billingAccountId/schedule-operations/:operationId",
		async ({ project, params }) => {
			return {
				success: true,
				data: await schedules
					.scope(privateProject(project))
					.operation(params.billingAccountId, params.operationId),
			};
		},
		{
			params: accountParamsSchema.extend({ operationId: z.uuid() }),
			detail: operationDetail({
				operationId: "getScheduleOperation",
				credentialAccess: "read_only",
				tags: ["billing"],
				path: "/v1/billing-accounts/:billingAccountId/schedule-operations/:operationId",
				responses: { 200: z.object({ success: z.literal(true), data: scheduleOperation }) },
			}),
		},
	);
	app.post(
		"/v1/admin/billing-accounts/:billingAccountId/schedule-operations/:operationId/retry",
		async ({ project, params, request }) => {
			const actor = requireActor(request.headers);
			const key = requireIdempotencyKey(request.headers.get("idempotency-key"));
			return {
				success: true,
				data: await schedules
					.scope(privateProject(project))
					.retry(params.billingAccountId, params.operationId, actor, key),
			};
		},
		{
			params: accountParamsSchema.extend({ operationId: z.uuid() }),
			parse: "none",
			detail: operationDetail({
				operationId: "retryScheduleOperation",
				tags: ["billing"],
				path: "/v1/admin/billing-accounts/:billingAccountId/schedule-operations/:operationId/retry",
				responses: { 200: z.object({ success: z.literal(true), data: scheduleOperation }) },
			}),
		},
	);
}
