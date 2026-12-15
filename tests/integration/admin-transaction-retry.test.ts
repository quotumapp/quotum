import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { resetAndSeedIntegrationData } from "./helpers/catalog-fixtures";
import {
	createLocalPostgresContext,
	describeLocalPostgres,
	integrationProjectContext,
	type LocalPostgresContext,
} from "./helpers/local-postgres";

const localDescribe = describeLocalPostgres(describe, describe.skip);
let context: LocalPostgresContext;

localDescribe("administration SERIALIZABLE retry", () => {
	beforeAll(async () => {
		context = await createLocalPostgresContext();
	});

	beforeEach(async () => {
		await resetAndSeedIntegrationData(context.sql);
	});

	afterAll(async () => {
		await context.sql.close();
	});

	it("retries a real 40001 serialization failure and commits the receipt once", async () => {
		const project = integrationProjectContext();
		const suffix = crypto.randomUUID().replaceAll("-", "");
		const sequence = `admin_retry_seq_${suffix}`;
		const triggerFunction = `admin_retry_trigger_fn_${suffix}`;
		const trigger = `admin_retry_trigger_${suffix}`;
		const operationKey = `retry-40001-${suffix}`;
		await context.sql.unsafe(`CREATE SEQUENCE ${sequence}`);
		await context.sql.unsafe(`
			CREATE FUNCTION ${triggerFunction}() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN
				IF NEW.project_id = '${project.projectInstanceId}'::uuid
					AND NEW.operation_key = '${operationKey}' THEN
					IF nextval('${sequence}') = 1 THEN
						RAISE EXCEPTION 'injected serialization failure' USING ERRCODE = '40001';
					END IF;
				END IF;
				RETURN NEW;
			END
			$$;
		`);
		await context.sql.unsafe(`
			CREATE TRIGGER ${trigger} BEFORE UPDATE ON billing_administration_receipts
			FOR EACH ROW EXECUTE FUNCTION ${triggerFunction}();
		`);
		try {
			let workCalls = 0;
			const response = await context.repository.withAdministrationReceipt(
				project.projectInstanceId,
				operationKey,
				"hash",
				async () => {
					workCalls += 1;
					return { status: 200, body: { success: true, data: { attempt: workCalls } } };
				},
			);

			expect(response).toEqual({ status: 200, body: { success: true, data: { attempt: 2 } } });
			expect(workCalls).toBe(2);
			const [stored] = await context.sql<
				Array<{
					response: { status: number; body: { success: boolean; data: { attempt: number } } };
				}>
			>`
				SELECT response FROM billing_administration_receipts
				WHERE project_id = ${project.projectInstanceId} AND operation_key = ${operationKey}
			`;
			expect(stored?.response).toEqual({
				status: 200,
				body: { success: true, data: { attempt: 2 } },
			});
			const [sequenceRow] = await context.sql<Array<{ last_value: string }>>`
				SELECT last_value::text FROM ${context.sql.unsafe(sequence)}
			`;
			expect(sequenceRow?.last_value).toBe("2");
		} finally {
			await context.sql.unsafe(
				`DROP TRIGGER IF EXISTS ${trigger} ON billing_administration_receipts`,
			);
			await context.sql.unsafe(`DROP FUNCTION IF EXISTS ${triggerFunction}()`);
			await context.sql.unsafe(`DROP SEQUENCE IF EXISTS ${sequence}`);
		}
	});
});
