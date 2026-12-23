/** The background process that answers a person's chats in Hermes Agent. */
export interface HermesGateway {
    running(): Promise<boolean>;
    /** Hermes names any live chats and asks before it interrupts them. */
    restart(): Promise<boolean>;
}
export declare const HERMES_RESTART_COMMAND = "hermes gateway restart --detach";
export declare const hermesGateway: HermesGateway;
//# sourceMappingURL=hermesGateway.d.ts.map