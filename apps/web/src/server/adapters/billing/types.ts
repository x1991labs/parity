/**
 * Billing port. One provider customer per organisation (shared by all x1991
 * products); one subscription per (organisation, product).
 */
export interface ProviderSubscription {
  id: string;
  status: string;
  customer: string | { id: string };
  cancel_at_period_end?: boolean;
  current_period_end?: number;
  metadata?: Record<string, string> | null;
  items?: {
    data?: { quantity?: number; current_period_end?: number; price?: { id?: string } }[];
  };
}

export interface CheckoutParams {
  customer: string;
  price: string;
  quantity: number;
  successUrl: string;
  cancelUrl: string;
  orgId: string;
  product: string;
}

export interface BillingApi {
  createCustomer(params: { email: string; name: string; orgId: string }): Promise<{ id: string }>;
  createCheckoutSession(params: CheckoutParams): Promise<{ id: string; url: string | null }>;
  createPortalSession(params: { customer: string; returnUrl: string }): Promise<{ url: string }>;
  retrieveSubscription(id: string): Promise<ProviderSubscription>;
}

export interface BillingStatus {
  provider: 'stripe' | 'local' | 'none';
  configured: boolean;
  reason: 'missing_configuration' | 'live_keys_not_permitted' | 'billing_disabled' | null;
}
