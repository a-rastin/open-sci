import { expect, test } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";

const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const CURRENT_TOTP = "287082";

type Session = { cookie: string };

test("Manager file access is authorized only through the owning Order or Revision Request route", async () => {
  const handleDashboardRequest = createManagerDashboard({
    managers: [
      {
        name: "manager-fulfilment",
        password: PASSWORD,
        totpSecret: TOTP_SECRET,
        permissions: ["fulfilment"],
      },
      {
        name: "manager-prices",
        password: PASSWORD,
        totpSecret: TOTP_SECRET,
        permissions: ["prices"],
      },
    ],
    files: [
      { id: "file-order", orderId: "order-1", content: "order intake content" },
      { id: "file-revision", revisionRequestId: "revision-1", content: "revision content" },
      { id: "file-unowned", content: "unowned content" },
    ],
    now: () => new Date(59_000),
  });

  const signIn = async (name: string): Promise<Session> => {
    const response = await handleDashboardRequest(
      new Request("https://shop.example/managers/sign-in", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ name, password: PASSWORD, totp: CURRENT_TOTP }),
      }),
    );
    expect(response.status).toBe(204);
    const cookies = response.headers.getSetCookie().map((cookie) => cookie.split(";")[0]);
    const sessionCookie = cookies.find((cookie) => cookie.startsWith("manager_session=")) ?? "";
    expect(sessionCookie).not.toBe("");
    return { cookie: sessionCookie };
  };

  const fetchFile = (session: Session | null, path: string) =>
    handleDashboardRequest(
      new Request(`https://shop.example${path}`, {
        headers: session ? { Cookie: session.cookie } : {},
      }),
    );

  const expectDenied = async (response: Response, secretContent: string, statuses: number[]) => {
    expect(statuses).toContain(response.status);
    const body = await response.text();
    expect(body).not.toContain(secretContent);
  };

  const fulfilmentManager = await signIn("manager-fulfilment");
  const genericManager = await signIn("manager-prices");

  const orderPath = "/managers/orders/order-1/files/file-order";
  const revisionPath = "/managers/revision-requests/revision-1/files/file-revision";

  await expectDenied(await fetchFile(null, orderPath), "order intake content", [401, 403, 404]);
  await expectDenied(await fetchFile(null, revisionPath), "revision content", [401, 403, 404]);

  await expectDenied(await fetchFile(genericManager, orderPath), "order intake content", [403, 404]);
  await expectDenied(await fetchFile(genericManager, revisionPath), "revision content", [403, 404]);

  const allowedOrderFile = await fetchFile(fulfilmentManager, orderPath);
  expect(allowedOrderFile.status).toBe(200);
  expect(await allowedOrderFile.text()).toBe("order intake content");

  const allowedRevisionFile = await fetchFile(fulfilmentManager, revisionPath);
  expect(allowedRevisionFile.status).toBe(200);
  expect(await allowedRevisionFile.text()).toBe("revision content");

  await expectDenied(
    await fetchFile(fulfilmentManager, "/managers/orders/order-other/files/file-order"),
    "order intake content",
    [403, 404],
  );
  await expectDenied(
    await fetchFile(fulfilmentManager, "/managers/orders/order-1/files/file-revision"),
    "revision content",
    [403, 404],
  );
  await expectDenied(
    await fetchFile(fulfilmentManager, "/managers/revision-requests/revision-other/files/file-revision"),
    "revision content",
    [403, 404],
  );
  await expectDenied(
    await fetchFile(fulfilmentManager, "/managers/revision-requests/revision-1/files/file-order"),
    "order intake content",
    [403, 404],
  );

  await expectDenied(
    await fetchFile(fulfilmentManager, "/managers/orders/order-1/files/file-unowned"),
    "unowned content",
    [403, 404],
  );
  await expectDenied(
    await fetchFile(fulfilmentManager, "/managers/revision-requests/revision-1/files/file-unowned"),
    "unowned content",
    [403, 404],
  );

  for (const path of ["/files/file-order", "/managers/files/file-order"]) {
    await expectDenied(await fetchFile(null, path), "order intake content", [401, 403, 404]);
    await expectDenied(await fetchFile(fulfilmentManager, path), "order intake content", [401, 403, 404]);
    await expectDenied(await fetchFile(genericManager, path), "order intake content", [401, 403, 404]);
  }
});
