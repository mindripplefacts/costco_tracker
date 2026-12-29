import { db } from '../firebase.js';

/**
 * Deletes every document matching `query` in bounded batches of 400
 * (stays well under Firestore's 500-op batch ceiling and avoids loading huge collections at once).
 */
export async function deleteQueryInBatches(baseQuery, batchSize = 400) {
  let totalDeleted = 0;
  while (true) {
    const snap = await baseQuery.limit(batchSize).get();
    if (snap.empty) break;
    const batch = db.batch();
    for (const doc of snap.docs) {
      batch.delete(doc.ref);
    }
    await batch.commit();
    totalDeleted += snap.size;
    if (snap.size < batchSize) break;
  }
  return totalDeleted;
}

export async function deleteAlertsForTrackedItem(ownerId, trackedItemId) {
  return deleteQueryInBatches(
    db
      .collection('alerts')
      .where('ownerId', '==', ownerId)
      .where('trackedItemId', '==', trackedItemId)
  );
}

export async function deleteAlertsForReceipt(ownerId, receiptId) {
  return deleteQueryInBatches(
    db
      .collection('alerts')
      .where('ownerId', '==', ownerId)
      .where('receiptId', '==', receiptId)
  );
}
