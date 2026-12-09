export interface GatewayCatalogPolicy {
  configuredOnly?: boolean;
  requireExistingCheckout?: boolean;
}

export interface GatewayPolicy {
  catalog?: GatewayCatalogPolicy;
}
