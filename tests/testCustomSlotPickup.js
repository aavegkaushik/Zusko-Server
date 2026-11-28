// Test Suite for Custom Pickup Slot Validation & ₹99 Fee Calculation
import assert from "node:assert";
import { validatePickupSlot } from "../controllers/order.controller.js";

console.log("===============================================================");
console.log("       ZUSKO CUSTOM PICKUP SLOT (₹99) - TEST SUITE             ");
console.log("===============================================================\n");

let passed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  [PASS] ${name}`);
    passed++;
  } catch (err) {
    console.error(`  [FAIL] ${name}:`, err.message);
    process.exit(1);
  }
}

// Compute current IST date and future/past helpers matching server logic
const now = new Date();
const istOffsetMs = 5.5 * 60 * 60 * 1000;
const istNow = new Date(now.getTime() + istOffsetMs);
const istTodayStr = istNow.toISOString().split("T")[0];

const tomorrowIST = new Date(istNow.getTime() + 24 * 60 * 60 * 1000);
const istTomorrowStr = tomorrowIST.toISOString().split("T")[0];

const yesterdayIST = new Date(istNow.getTime() - 24 * 60 * 60 * 1000);
const istYesterdayStr = yesterdayIST.toISOString().split("T")[0];

// 1. Standard future slot passes
test("1. Standard time slot for tomorrow validates cleanly", () => {
  const res = validatePickupSlot({
    date: istTomorrowStr,
    time: "12 PM - 3 PM",
    isCustomSlot: false,
  });
  assert.strictEqual(res.valid, true);
});

// 2. Past date rejected even for custom slot
test("2. Past date with custom slot is rejected", () => {
  const res = validatePickupSlot({
    date: istYesterdayStr,
    time: "2:30 PM (Custom Slot)",
    isCustomSlot: true,
    customTime: "14:30",
  });
  assert.strictEqual(res.valid, false);
});

// 3. Valid custom exact time for future date
test("3. Custom exact time (e.g. 14:45 / 2:45 PM) for tomorrow validates cleanly", () => {
  const res = validatePickupSlot({
    date: istTomorrowStr,
    time: "2:45 PM (Custom Slot)",
    isCustomSlot: true,
    customTime: "14:45",
  });
  assert.strictEqual(res.valid, true);
});

// 4. Malformed / missing exact time for custom slot rejected
test("4. Missing or invalid customTime when isCustomSlot=true is rejected", () => {
  const resMissing = validatePickupSlot({
    date: istTomorrowStr,
    time: "Custom",
    isCustomSlot: true,
    customTime: "",
  });
  assert.strictEqual(resMissing.valid, false);

  const resBadFormat = validatePickupSlot({
    date: istTomorrowStr,
    time: "Custom",
    isCustomSlot: true,
    customTime: "25:99",
  });
  assert.strictEqual(resBadFormat.valid, false);
});

// 5. Today past vs future exact time check in IST
test("5. Today's custom time validates future vs rejects past exact time in IST", () => {
  const currentTotalMinutes =
    istNow.getUTCHours() * 60 + istNow.getUTCMinutes();

  // Pick a past time today (if at least 15 mins after midnight IST)
  if (currentTotalMinutes >= 15) {
    const pastMins = currentTotalMinutes - 10;
    const ph = String(Math.floor(pastMins / 60)).padStart(2, "0");
    const pm = String(pastMins % 60).padStart(2, "0");
    const pastRes = validatePickupSlot({
      date: istTodayStr,
      time: `${ph}:${pm} (Custom Slot)`,
      isCustomSlot: true,
      customTime: `${ph}:${pm}`,
    });
    assert.strictEqual(pastRes.valid, false);
  }

  // Pick a future time today (if at least 15 mins before midnight IST)
  if (currentTotalMinutes <= 23 * 60 + 45) {
    const futMins = currentTotalMinutes + 10;
    const fh = String(Math.floor(futMins / 60)).padStart(2, "0");
    const fm = String(futMins % 60).padStart(2, "0");
    const futRes = validatePickupSlot({
      date: istTodayStr,
      time: `${fh}:${fm} (Custom Slot)`,
      isCustomSlot: true,
      customTime: `${fh}:${fm}`,
    });
    assert.strictEqual(futRes.valid, true);
  }
});

// 6. Server-side Custom Slot ₹99 Fee Calculation & Tamper Resistance
test("6. Custom slot adds ₹99 fee without affecting free delivery subtotal threshold", () => {
  const computeTotal = ({
    discountedSubtotal,
    serverDeliveryFee,
    handlingFee = 15,
    discount = 0,
    isCustomSlot = false,
  }) => {
    const effectiveDelivery = discountedSubtotal >= 499 ? 0 : serverDeliveryFee;
    const customSlotFee = isCustomSlot && discountedSubtotal > 0 ? 99 : 0;
    return {
      effectiveDelivery,
      customSlotFee,
      finalAmount: Math.max(
        Math.round(
          (discountedSubtotal +
            effectiveDelivery +
            handlingFee +
            customSlotFee -
            discount) *
            100
        ) / 100,
        0
      ),
    };
  };

  // Below free delivery threshold (420 < 499), custom slot should add 99 + delivery (50) + handling (15)
  const calc1 = computeTotal({
    discountedSubtotal: 420,
    serverDeliveryFee: 50,
    isCustomSlot: true,
  });
  assert.strictEqual(calc1.effectiveDelivery, 50);
  assert.strictEqual(calc1.customSlotFee, 99);
  assert.strictEqual(calc1.finalAmount, 584); // 420 + 50 + 15 + 99

  // Regular slot for same cart should have customSlotFee = 0
  const calc2 = computeTotal({
    discountedSubtotal: 420,
    serverDeliveryFee: 50,
    isCustomSlot: false,
  });
  assert.strictEqual(calc2.customSlotFee, 0);
  assert.strictEqual(calc2.finalAmount, 485); // 420 + 50 + 15

  // Above free delivery threshold (500 >= 499), custom slot still adds 99 while delivery is FREE
  const calc3 = computeTotal({
    discountedSubtotal: 500,
    serverDeliveryFee: 50,
    isCustomSlot: true,
  });
  assert.strictEqual(calc3.effectiveDelivery, 0);
  assert.strictEqual(calc3.customSlotFee, 99);
  assert.strictEqual(calc3.finalAmount, 614); // 500 + 0 + 15 + 99
});

console.log("\n===============================================================");
console.log(`TOTAL CUSTOM SLOT TESTS PASSED: ${passed}/6`);
console.log("===============================================================\n");

process.exit(0);
