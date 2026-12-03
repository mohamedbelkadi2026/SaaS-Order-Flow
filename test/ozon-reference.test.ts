import assert from "node:assert/strict";
import test from "node:test";
import { ozonTrackingReferences, prepareOzonTrackingReference, OzonReferenceVerificationError } from "../server/services/carriers/ozon-reference";

const input = {
  orderId: 77147, orderNumber: "YC-749-81e6b3b7-187c-4e59-b7d9-85f772412514",
  customerName: "Test Receiver", phone: "0600000000", address: "Test address", totalPrice: 14900,
};
const missing = {
  status: 200, data: { CHECK_API: { RESULT: "SUCCESS" },
    "PARCEL-INFO": { CUSTOMER: { RESULT: "SUCCESS" }, RESULT: "ERROR", MESSAGE: "Invalid Tracking Number" } },
};
const legacyParcel = () => ({ status: 200, data: { CHECK_API: { RESULT: "SUCCESS" }, "PARCEL-INFO": {
  CUSTOMER: { RESULT: "SUCCESS" }, RESULT: "SUCCESS", INFOS: {
    "TRACKING-NUMBER": `TG-${input.orderNumber}`, RECEIVER: input.customerName,
    PHONE: "0600000000", ADDRESS: input.address, PRICE: 149,
  },
} } });

test("long YouCan barcodes become short, deterministic and unique across shops with the same order counter", () => {
  assert.equal(ozonTrackingReferences(input).requested, "TG-YCU-77147");
  assert.notEqual(ozonTrackingReferences(input).requested,
    ozonTrackingReferences({ orderId: 999, orderNumber: "YC-77147" }).requested);
  const other = { ...input, orderId: 77148, orderNumber: input.orderNumber.replace("81e6b3b7", "91e6b3b7") };
  assert.notEqual(ozonTrackingReferences(input).requested, ozonTrackingReferences(other).requested);
  assert.equal(input.orderNumber, "YC-749-81e6b3b7-187c-4e59-b7d9-85f772412514");
});

test("ordinary references and invalid internal IDs retain their original Ozon behavior", async () => {
  for (const orderNumber of ["YC-749", "WP-123", "MAN-123", "749", "", "YC-749-not-a-uuid"]) {
    let calls = 0;
    const result = await prepareOzonTrackingReference({ ...input, orderNumber }, async () => { calls++; return missing; });
    assert.equal(calls, 0);
    assert.equal(result.tracking, orderNumber ? `TG-${orderNumber}` : null);
  }
  for (const orderId of [0, -1, NaN, 1.5]) assert.equal(ozonTrackingReferences({ ...input, orderId }).requested, `TG-${input.orderNumber}`);
});

test("only an authenticated explicit missing-parcel reply permits the short reference", async () => {
  const calls: string[] = [];
  const result = await prepareOzonTrackingReference(input, async ref => { calls.push(ref); return missing; });
  assert.deepEqual(calls, [`TG-${input.orderNumber}`, "TG-YC-77147"]);
  assert.deepEqual(result, { tracking: "TG-YCU-77147", existing: false });
});

test("a previously created legacy parcel is linked under its original tracking without another creation", async () => {
  assert.deepEqual(await prepareOzonTrackingReference(input, async () => legacyParcel()), {
    tracking: `TG-${input.orderNumber}`, existing: true,
  });
});

test("a parcel sent by the previous compact release is recovered rather than recreated", async () => {
  const existing = legacyParcel();
  existing.data["PARCEL-INFO"].INFOS["TRACKING-NUMBER"] = "TG-YC-77147";
  const result = await prepareOzonTrackingReference(input, async ref =>
    ref === `TG-${input.orderNumber}` ? missing : existing);
  assert.deepEqual(result, { tracking: "TG-YC-77147", existing: true });
});

test("blocked, unauthenticated, malformed or conflicting legacy lookups fail closed", async () => {
  const conflict = legacyParcel();
  conflict.data["PARCEL-INFO"].INFOS.PHONE = "0700000000";
  for (const response of [
    { status: 403, data: missing.data }, { status: 503, data: null },
    { status: 200, data: {} }, { status: 200, data: { CHECK_API: { RESULT: "ERROR" }, "PARCEL-INFO": missing.data["PARCEL-INFO"] } },
    { status: 200, data: { CHECK_API: { RESULT: "SUCCESS" }, "PARCEL-INFO": { ...missing.data["PARCEL-INFO"], CUSTOMER: { RESULT: "ERROR" } } } },
    conflict,
  ]) await assert.rejects(prepareOzonTrackingReference(input, async () => response), OzonReferenceVerificationError);
  await assert.rejects(prepareOzonTrackingReference(input, async () => { throw new Error("timeout"); }), /timeout/);
});

test("the Ozon dispatch payload and duplicate recovery both use the same short reference", async () => {
  process.env.DATABASE_URL ||= "postgresql://test:test@localhost:5432/test";
  const { default: axios } = await import("axios");
  const { shipOrderToCarrier } = await import("../server/services/carrier-service");
  const original = axios.defaults.adapter;
  const requests: { url: string; body: string }[] = [];
  const shortParcel = legacyParcel();
  shortParcel.data["PARCEL-INFO"].INFOS["TRACKING-NUMBER"] = "TG-YCU-77147";
  axios.defaults.adapter = async config => {
    const body = config.data.getBuffer().toString();
    const url = config.url || "";
    requests.push({ url, body });
    const data = url.endsWith("add-parcel")
      ? { "ADD-PARCEL": { RESULT: "ERROR", MESSAGE: "Tracking Number Used Before" } }
      : body.includes("TG-YCU-77147") ? shortParcel.data : missing.data;
    return { config, data, status: 200, statusText: "OK", headers: {} };
  };
  try {
    const result = await shipOrderToCarrier("ozonexpress", { apiKey: "test-only" }, {
      ...input, storeId: 91, city: "Casablanca", cityId: "1", productName: "Test product", canOpen: true,
      ozonSettings: { ozonExpressCustomerId: "1", ozonParcelStock: "0" },
    } as any);
    assert.equal(result.success, true);
    assert.equal(result.trackingNumber, "TG-YCU-77147");
    assert.equal(requests.filter(r => r.url.endsWith("add-parcel")).length, 1);
    assert.equal(requests.length, 4);
    const create = requests.find(r => r.url.endsWith("add-parcel"))!.body;
    assert.match(create, /TG-YCU-77147/);
    assert.doesNotMatch(create, /81e6b3b7/);
    for (const value of ["Test Receiver", "0600000000", "Test address", "149", "Test product"]) assert.ok(create.includes(value));
    assert.ok(requests[3].body.includes("TG-YCU-77147"));
  } finally { axios.defaults.adapter = original; }
});
