import test from "node:test";
import assert from "node:assert/strict";
import { assertValidTransition } from "../../src/lib/state-machine.js";
import { AppError } from "../../src/lib/errors.js";

test("allows legal happy-path transitions with correct roles", () => {
  assert.doesNotThrow(() =>
    assertValidTransition({
      from: "PLACED",
      to: "ACCEPTED",
      actorRole: "RESTAURANT",
      paymentStatus: "SUCCEEDED",
      riderId: null,
    })
  );
  assert.doesNotThrow(() =>
    assertValidTransition({
      from: "ACCEPTED",
      to: "READY",
      actorRole: "RESTAURANT",
      paymentStatus: "SUCCEEDED",
      riderId: null,
    })
  );
  assert.doesNotThrow(() =>
    assertValidTransition({
      from: "READY",
      to: "PICKED_UP",
      actorRole: "RIDER",
      paymentStatus: "SUCCEEDED",
      riderId: "rider-1",
    })
  );
  assert.doesNotThrow(() =>
    assertValidTransition({
      from: "PICKED_UP",
      to: "DELIVERED",
      actorRole: "RIDER",
      paymentStatus: "SUCCEEDED",
      riderId: "rider-1",
    })
  );
});

test("rejects accepting an order before payment succeeds (M6 invariant)", () => {
  assert.throws(
    () =>
      assertValidTransition({
        from: "PLACED",
        to: "ACCEPTED",
        actorRole: "RESTAURANT",
        paymentStatus: "PENDING",
        riderId: null,
      }),
    (err: unknown) => err instanceof AppError && err.statusCode === 409 && err.code === "PAYMENT_REQUIRED"
  );
});

test("rejects illegal skipped and backward transitions", () => {
  const illegalCases = [
    ["PLACED", "READY"],
    ["PLACED", "PICKED_UP"],
    ["PLACED", "DELIVERED"],
    ["ACCEPTED", "DELIVERED"],
    ["READY", "ACCEPTED"],
    ["PICKED_UP", "READY"],
    ["DELIVERED", "PLACED"],
    ["DELIVERED", "CANCELLED"],
    ["CANCELLED", "ACCEPTED"],
  ] as const;

  for (const [from, to] of illegalCases) {
    assert.throws(
      () =>
        assertValidTransition({
          from,
          to,
          actorRole: "ADMIN",
          paymentStatus: "SUCCEEDED",
          riderId: "rider-1",
        }),
      (err: unknown) => err instanceof AppError && err.statusCode === 409 && err.code === "INVALID_TRANSITION",
      `Expected ${from} -> ${to} to be rejected`
    );
  }
});

test("enforces role permissions and cancellation rules", () => {
  assert.throws(
    () =>
      assertValidTransition({
        from: "ACCEPTED",
        to: "READY",
        actorRole: "CUSTOMER",
        paymentStatus: "SUCCEEDED",
        riderId: null,
      }),
    (err: unknown) => err instanceof AppError && err.statusCode === 403
  );

  assert.throws(
    () =>
      assertValidTransition({
        from: "READY",
        to: "CANCELLED",
        actorRole: "CUSTOMER",
        paymentStatus: "SUCCEEDED",
        riderId: null,
      }),
    (err: unknown) => err instanceof AppError && err.statusCode === 403 && err.code === "CANCEL_NOT_ALLOWED"
  );

  assert.throws(
    () =>
      assertValidTransition({
        from: "READY",
        to: "PICKED_UP",
        actorRole: "RIDER",
        paymentStatus: "SUCCEEDED",
        riderId: null,
      }),
    (err: unknown) => err instanceof AppError && err.statusCode === 409 && err.code === "NO_RIDER_ASSIGNED"
  );
});
