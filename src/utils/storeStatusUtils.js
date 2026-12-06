/**
 * Shared utilities for store ownership and subscription/payment state checks.
 * Kept aligned with Dealzhub-mobile-app's storeStatusUtils.ts so Web and Mobile
 * evaluate store access and subscription status identically.
 */

export const isStoreOwnerUser = (store, user) => {
  if (!store || !user) return false;

  const candidateIds = [
    user?.uid,
    user?.id,
    user?.providerData?.[0]?.uid,
    user?.user?.id,
  ].filter(Boolean);

  if (store.userId && candidateIds.includes(store.userId)) {
    return true;
  }

  const storeEmail = typeof store.email === 'string' ? store.email.trim().toLowerCase() : '';
  const candidateEmails = [
    user?.email,
    user?.providerData?.[0]?.email,
    user?.user?.email,
  ]
    .filter((e) => typeof e === 'string' && e.trim().length > 0)
    .map((e) => e.trim().toLowerCase());

  if (storeEmail && candidateEmails.includes(storeEmail)) {
    return true;
  }

  return false;
};

export const parseFirestoreDate = (value) => {
  if (!value) return null;
  if (typeof value?.toDate === 'function') {
    return value.toDate();
  }
  if (typeof value?.seconds === 'number') {
    return new Date(value.seconds * 1000);
  }
  if (typeof value?._seconds === 'number') {
    return new Date(value._seconds * 1000);
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

export const getStoreSubscriptionState = (store) => {
  if (!store) {
    return {
      vendorStatus: 'pending',
      paymentStatus: '',
      isApprovedOrPrivate: false,
      isPendingStatus: true,
      isPaid: false,
      isPaymentPending: false,
      subscriptionEndDate: null,
      isExpired: false,
      isActive: false,
      canManageProducts: false,
    };
  }

  const vendorStatus = (store.vendorStatus || 'pending').toString().trim().toLowerCase();
  const paymentStatus = (store.paymentStatus || '').toString().trim().toLowerCase();

  const isApprovedOrPrivate = vendorStatus === 'approved' || vendorStatus === 'private';
  const isPendingStatus = vendorStatus === 'pending';
  const isPaid = paymentStatus === 'paid';

  const isUnpaidState = ['pending', 'failed', 'refunded', 'unpaid'].includes(paymentStatus);
  const isPaymentPending = isUnpaidState || (isPendingStatus && !isPaid);

  const subscriptionEndDate = parseFirestoreDate(store.subscriptionEndDate);
  const isExpired = subscriptionEndDate ? new Date() > subscriptionEndDate : false;

  const isActive = !isPaymentPending && !isExpired && (isPaid || isApprovedOrPrivate);
  const canManageProducts = isApprovedOrPrivate && !isPaymentPending && !isExpired;

  return {
    vendorStatus,
    paymentStatus,
    isApprovedOrPrivate,
    isPendingStatus,
    isPaid,
    isPaymentPending,
    subscriptionEndDate,
    isExpired,
    isActive,
    canManageProducts,
  };
};
