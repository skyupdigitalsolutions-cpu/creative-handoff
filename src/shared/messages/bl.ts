// File: src/shared/messages/bl.ts

/**
 * BL: billing messages (BPD §25.22). Text must match the BPD exactly.
 * BL-09 is used from Week 1 by the over-limit guard (G-17); the rest arrive with billing in Week 4.
 */
export const BL_MESSAGES = {
  'BL-03': "We couldn't start the payment. Please try again in a minute. You have not been charged.",
  'BL-04': 'Payment was cancelled. You have not been charged.',
  'BL-05':
    "Your payment didn't go through: {reason}. Please try another payment method. You have not been charged.",
  'BL-06': "Confirming your payment… please don't close this page.",
  'BL-07': 'Payment successful. Your workspace is now on the {plan} plan.',
  'BL-08':
    "Your bank is still confirming the payment. This can take a few minutes. We'll email you as soon as it's done.",
  'BL-09':
    'Your workspace is over its {limit} limit on the {plan} plan. Upgrade, or free up {what}, to continue.',
  'BL-10':
    "Switch to {plan} at the end of your billing period on {date}? If you're using more than {plan} allows, uploads and invitations will pause until you're within the limits. Nothing is deleted.",
  'BL-11': 'Cancel your {plan} plan? It stays active until {date}, then your workspace moves to Free.',
  'BL-12': 'Your plan will end on {date}.',
  'BL-13': 'Your {plan} plan will continue.',
} as const;
