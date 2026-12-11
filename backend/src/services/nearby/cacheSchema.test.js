const test = require('node:test');
const assert = require('node:assert/strict');
const NearbyCellCache = require('../../models/NearbyCellCache');

test('the place cache keeps whole places, including their "type" field', async () => {
  const place = { id: 'geoapify:a', type: 'hospital', name: 'A', lat: 19.1, lng: 72.8, phone: null, address: null, openingHours: null };
  const doc = new NearbyCellCache({ cell: 'c', source: 'geoapify', fetchedAt: new Date(), places: [place] });
  await doc.validate(); // no database needed
  assert.deepEqual(doc.toObject().places[0], place);
});
