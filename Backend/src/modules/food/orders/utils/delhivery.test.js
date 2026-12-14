import test from 'node:test';
import assert from 'node:assert/strict';

import { mapDelhiveryStatusToOrderStatus } from './delhivery.js';

test('Delhivery fulfilmentStatus maps onto the existing OrderStatus enum', () => {
    assert.equal(mapDelhiveryStatusToOrderStatus('searching_for_agent'), 'ready_for_pickup');
    assert.equal(mapDelhiveryStatusToOrderStatus('agent_assigned'), 'ready_for_pickup');
    assert.equal(mapDelhiveryStatusToOrderStatus('at_pickup'), 'reached_pickup');
    assert.equal(mapDelhiveryStatusToOrderStatus('out_for_delivery'), 'picked_up');
    assert.equal(mapDelhiveryStatusToOrderStatus('at_delivery'), 'reached_drop');
    assert.equal(mapDelhiveryStatusToOrderStatus('order_delivered'), 'delivered');
    assert.equal(mapDelhiveryStatusToOrderStatus('cancelled'), 'cancelled_by_admin');
});

test('an unrecognized or missing status maps to null, so the caller keeps the existing orderStatus', () => {
    assert.equal(mapDelhiveryStatusToOrderStatus('something_new'), null);
    assert.equal(mapDelhiveryStatusToOrderStatus(undefined), null);
});
