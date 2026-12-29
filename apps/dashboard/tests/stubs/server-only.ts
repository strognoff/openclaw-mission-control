/**
 * Inert stand-in for the "server-only" package.
 *
 * The real package throws when it is imported outside a React Server
 * Component bundle, which is exactly what vitest is. The route handlers
 * import it purely as a marker, so an empty module is the right stub.
 */
export {};
