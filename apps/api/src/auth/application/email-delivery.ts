export interface AuthEmail {
  kind: 'verify-email' | 'reset-password';
  to: string;
  url: string;
}

export interface EmailDelivery {
  send(email: AuthEmail): Promise<void>;
}
