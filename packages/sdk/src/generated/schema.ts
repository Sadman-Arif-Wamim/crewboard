// Generated from openapi.json by `pnpm sdk:generate`. Do not edit.

export interface paths {
    "/healthz": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Reports that the process is up */
        get: {
            parameters: {
                query?: never;
                header?: never;
                path?: never;
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            /** @enum {string} */
                            status: "ok";
                        };
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/readyz": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Reports whether the server can reach its database */
        get: {
            parameters: {
                query?: never;
                header?: never;
                path?: never;
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            /** @enum {string} */
                            status: "ok";
                        };
                    };
                };
                /** @description The database is not reachable */
                503: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/auth/sign-up/options": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Starts a sign-up: returns options for creating the first passkey */
        post: {
            parameters: {
                query?: never;
                header?: never;
                path?: never;
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        display_name: string;
                    };
                };
            };
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            challenge_id: string;
                            public_key: {
                                [key: string]: unknown;
                            };
                        };
                    };
                };
                /** @description The request did not come from an allowed Origin */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The display name is invalid */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description Too many such requests from this client */
                429: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/auth/sign-up": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Completes a sign-up: creates the person, their passkey and organization, and signs in */
        post: {
            parameters: {
                query?: never;
                header?: never;
                path?: never;
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        challenge_id: string;
                        credential: {
                            id: string;
                            rawId: string;
                            /** @enum {string} */
                            type: "public-key";
                            response: {
                                clientDataJSON: string;
                                attestationObject: string;
                                authenticatorData?: string;
                                transports?: string[];
                                publicKeyAlgorithm?: number;
                                publicKey?: string;
                            };
                            /** @enum {string} */
                            authenticatorAttachment?: "platform" | "cross-platform";
                            clientExtensionResults: {
                                credProps?: {
                                    rk?: boolean;
                                } & {
                                    [key: string]: unknown;
                                };
                            } & {
                                [key: string]: unknown;
                            };
                        };
                        organization_name?: string;
                    };
                };
            };
            responses: {
                /** @description Default Response */
                201: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            user: {
                                id: string;
                                display_name: string;
                            };
                            organization: {
                                id: string;
                                name: string;
                                /** @enum {string} */
                                role: "admin" | "member";
                            };
                        };
                    };
                };
                /** @description The challenge is invalid, expired or used, or the passkey did not verify */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request did not come from an allowed Origin */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The passkey is already registered: sign in with it instead */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization name is invalid */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description Too many such requests from this client */
                429: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/auth/sign-in/options": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Starts a sign-in: returns options for using any passkey for this site */
        post: {
            parameters: {
                query?: never;
                header?: never;
                path?: never;
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            challenge_id: string;
                            public_key: {
                                [key: string]: unknown;
                            };
                        };
                    };
                };
                /** @description The request did not come from an allowed Origin */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description Too many such requests from this client */
                429: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/auth/sign-in": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Completes a sign-in with a passkey, starting a new session */
        post: {
            parameters: {
                query?: never;
                header?: never;
                path?: never;
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        challenge_id: string;
                        credential: {
                            id: string;
                            rawId: string;
                            /** @enum {string} */
                            type: "public-key";
                            response: {
                                clientDataJSON: string;
                                authenticatorData: string;
                                signature: string;
                                userHandle?: string;
                            };
                            /** @enum {string} */
                            authenticatorAttachment?: "platform" | "cross-platform";
                            clientExtensionResults: {
                                [key: string]: unknown;
                            };
                        };
                    };
                };
            };
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            user: {
                                id: string;
                                display_name: string;
                            };
                        };
                    };
                };
                /** @description The challenge is invalid, expired or used */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description Signing in with this passkey failed */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request did not come from an allowed Origin */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description Too many such requests from this client */
                429: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/auth/sign-out": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Signs out: revokes the session and clears its cookie
         * @description Acts for no organization, so someone who belongs to none can sign out too. A second request finds nobody signed in and answers 401, which a client may take as signed out.
         */
        post: {
            parameters: {
                query?: never;
                header?: {
                    "idempotency-key"?: string;
                    "crewboard-org-id"?: string;
                };
                path?: never;
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                204: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content?: never;
                };
                /** @description Nobody is signed in */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request did not come from an allowed Origin */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/invite/lookup": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Says which organization an invite’s link is for and who made it
         * @description Changes nothing, so a link can be opened as often as one likes.
         */
        post: {
            parameters: {
                query?: never;
                header?: never;
                path?: never;
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        token: string;
                    };
                };
            };
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            organization: {
                                id: string;
                                name: string;
                            };
                            invited_by: {
                                display_name: string;
                            };
                            expires_at: string;
                        };
                    };
                };
                /** @description The request did not come from an allowed Origin */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description InviteNotUsable: the link is wrong, used, revoked or expired. The answer is the same for all, and says nothing about an organization */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description Too many such requests from this client */
                429: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/invite/accept": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Joins the organization of an invite’s link, as the signed-in person
         * @description Uses the link up and makes the person a member. Someone who is a member already stays as they are, and the link stays unused. So sending it again, after an answer that was lost, does nothing more.
         */
        post: {
            parameters: {
                query?: never;
                header?: {
                    "idempotency-key"?: string;
                    "crewboard-org-id"?: string;
                };
                path?: never;
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        token: string;
                    };
                };
            };
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            organization: {
                                id: string;
                                name: string;
                                /** @enum {string} */
                                role: "admin" | "member";
                            };
                            already_member: boolean;
                        };
                    };
                };
                /** @description Nobody is signed in */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request did not come from an allowed Origin */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description InviteNotUsable: the link is wrong, used, revoked or expired. The answer is the same for all, and says nothing about an organization */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/auth/sign-up/invite": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Completes a sign-up with an invite’s link: creates the person as a member, signed in
         * @description Takes a challenge from POST /v1/auth/sign-up/options, as every sign-up does. The person gets no organization of their own. If it fails, no account is made and the link stays unused.
         */
        post: {
            parameters: {
                query?: never;
                header?: never;
                path?: never;
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        challenge_id: string;
                        credential: {
                            id: string;
                            rawId: string;
                            /** @enum {string} */
                            type: "public-key";
                            response: {
                                clientDataJSON: string;
                                attestationObject: string;
                                authenticatorData?: string;
                                transports?: string[];
                                publicKeyAlgorithm?: number;
                                publicKey?: string;
                            };
                            /** @enum {string} */
                            authenticatorAttachment?: "platform" | "cross-platform";
                            clientExtensionResults: {
                                credProps?: {
                                    rk?: boolean;
                                } & {
                                    [key: string]: unknown;
                                };
                            } & {
                                [key: string]: unknown;
                            };
                        };
                        token: string;
                    };
                };
            };
            responses: {
                /** @description Default Response */
                201: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            user: {
                                id: string;
                                display_name: string;
                            };
                            organization: {
                                id: string;
                                name: string;
                                /** @enum {string} */
                                role: "admin" | "member";
                            };
                        };
                    };
                };
                /** @description The challenge is invalid, expired or used, or the passkey did not verify */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request did not come from an allowed Origin */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description InviteNotUsable: the link is wrong, used, revoked or expired. The answer is the same for all, and says nothing about an organization */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The passkey is already registered: sign in with it instead */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description Too many such requests from this client */
                429: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/me": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** The signed-in person and the organizations they belong to */
        get: {
            parameters: {
                query?: never;
                header?: never;
                path?: never;
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            user: {
                                id: string;
                                display_name: string;
                            };
                            organizations: {
                                id: string;
                                name: string;
                                /** @enum {string} */
                                role: "admin" | "member";
                            }[];
                        };
                    };
                };
                /** @description Nobody is signed in */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/me/passkeys": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** The signed-in person’s passkeys */
        get: {
            parameters: {
                query?: never;
                header?: never;
                path?: never;
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            passkeys: {
                                id: string;
                                created_at: string;
                                last_used_at: string | null;
                                transports: string[];
                            }[];
                        };
                    };
                };
                /** @description Nobody is signed in */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        put?: never;
        /** Completes adding a passkey for the signed-in person */
        post: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                };
                path?: never;
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        challenge_id: string;
                        credential: {
                            id: string;
                            rawId: string;
                            /** @enum {string} */
                            type: "public-key";
                            response: {
                                clientDataJSON: string;
                                attestationObject: string;
                                authenticatorData?: string;
                                transports?: string[];
                                publicKeyAlgorithm?: number;
                                publicKey?: string;
                            };
                            /** @enum {string} */
                            authenticatorAttachment?: "platform" | "cross-platform";
                            clientExtensionResults: {
                                credProps?: {
                                    rk?: boolean;
                                } & {
                                    [key: string]: unknown;
                                };
                            } & {
                                [key: string]: unknown;
                            };
                        };
                    };
                };
            };
            responses: {
                /** @description Default Response */
                201: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            id: string;
                            created_at: string;
                            last_used_at: string | null;
                            transports: string[];
                        };
                    };
                };
                /** @description The request, its Idempotency-Key or its Crewboard-Org-Id is invalid */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the selected organization, or the Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The passkey is already registered */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The Idempotency-Key was already used for a different request */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/me/passkeys/options": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Starts adding a passkey: returns options for creating it */
        post: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                };
                path?: never;
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            challenge_id: string;
                            public_key: {
                                [key: string]: unknown;
                            };
                        };
                    };
                };
                /** @description The request, its Idempotency-Key or its Crewboard-Org-Id is invalid */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the selected organization, or the Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A request with the same Idempotency-Key is still being processed */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The Idempotency-Key was already used for a different request */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/me/passkeys/{passkey_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        /** Removes a passkey, unless it is the last, and ends the sessions it signed in */
        delete: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                };
                path: {
                    passkey_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                204: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content?: never;
                };
                /** @description The request, its Idempotency-Key or its Crewboard-Org-Id is invalid */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the selected organization, or the Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The signed-in person has no such passkey */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description It is their last passkey */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The Idempotency-Key was already used for a different request */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/members": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Lists the organization’s members, a page at a time
         * @description Every member may read it: names, roles, and when each joined.
         */
        get: {
            parameters: {
                query?: {
                    limit?: number;
                    cursor?: string;
                };
                header?: {
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            items: {
                                id: string;
                                display_name: string;
                                /** @enum {string} */
                                role: "admin" | "member";
                                joined_at: string;
                            }[];
                            next_cursor: string | null;
                        };
                    };
                };
                /** @description The limit or the cursor is invalid */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the organization */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/former-members": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Lists the people who left the organization, a page at a time
         * @description So that history, which holds IDs only, can still name them. Someone who joins again is listed as a member only.
         */
        get: {
            parameters: {
                query?: {
                    limit?: number;
                    cursor?: string;
                };
                header?: {
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            items: {
                                id: string;
                                display_name: string;
                                left_at: string;
                            }[];
                            next_cursor: string | null;
                        };
                    };
                };
                /** @description The limit or the cursor is invalid */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the organization */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/members/{user_id}/role": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /**
         * Gives a member another role
         * @description For admins, who may change their own role too while another admin remains. It counts from the member’s next request. The role they have already changes nothing and records no event. Crewboard-Event-Seq holds the seq of the member.role_changed event, or, when nothing changed, of the organization’s latest event.
         */
        put: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    user_id: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        /** @enum {string} */
                        role: "admin" | "member";
                    };
                };
            };
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            id: string;
                            display_name: string;
                            /** @enum {string} */
                            role: "admin" | "member";
                            joined_at: string;
                        };
                    };
                };
                /** @description The request or its Idempotency-Key is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description NotAMember: the caller is not a member of the organization. AdminRequired: they are, but not an admin. Or the Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description MemberNotFound: the organization has no such member */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description LastAdmin: the organization would be left without an admin. Or a request with the same Idempotency-Key is still being processed */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The Idempotency-Key was already used for a different request */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/members/{user_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        /**
         * Removes a member, or leaves the organization
         * @description An admin may remove anyone; a member only themselves, which is leaving. It counts from the person’s next request, and closes their live streams. Runners they approved stay paired, since runners belong to the organization. Crewboard-Event-Seq holds the seq of the member.removed event.
         */
        delete: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    user_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                204: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content?: never;
                };
                /** @description The request or its Idempotency-Key is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description NotAMember: the caller is not a member of the organization, which is also the answer to a retry by someone who has left. AdminRequired: only an admin may remove someone else. Or the Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description MemberNotFound: the organization has no such member */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description LastAdmin: the organization would be left without an admin. Or a request with the same Idempotency-Key is still being processed */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The Idempotency-Key was already used for a different request */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/invites": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Lists the organization’s open invites
         * @description For admins. Invites that were used, revoked or have expired are left out. There are at most 20, so they come in one answer. No link can be made from it: the server never had the links’ tokens.
         */
        get: {
            parameters: {
                query?: never;
                header?: {
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            items: {
                                id: string;
                                created_by: string;
                                created_at: string;
                                expires_at: string;
                            }[];
                        };
                    };
                };
                /** @description The path names no organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description NotAMember: the caller is not a member of the organization. AdminRequired: they are, but not an admin */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        put?: never;
        /**
         * Makes an invite, with which one person can join as a member
         * @description For admins. The client makes 32 random bytes, the link’s token, and sends only their SHA-256 hash, so the server never holds a link that works. It cannot tell whether they were random: a client must take them from a cryptographic source. The invite lasts 7 days. Crewboard-Event-Seq holds the seq of the invite.created event.
         */
        post: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        token_hash: string;
                    };
                };
            };
            responses: {
                /** @description Default Response */
                201: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            id: string;
                            created_by: string;
                            created_at: string;
                            expires_at: string;
                        };
                    };
                };
                /** @description The request or its Idempotency-Key is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description NotAMember: the caller is not a member of the organization. AdminRequired: they are, but not an admin. Or the Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description TooManyInvites: the organization has as many open invites as it may. InviteTokenTaken: an invite has this hash already. Or a request with the same Idempotency-Key is still being processed */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The Idempotency-Key was already used for a different request */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/invites/{invite_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        /**
         * Revokes an open invite, so that nobody can join with it
         * @description For admins, whoever made it. Crewboard-Event-Seq holds the seq of the invite.revoked event.
         */
        delete: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    invite_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                204: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content?: never;
                };
                /** @description The request or its Idempotency-Key is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description NotAMember: the caller is not a member of the organization. AdminRequired: they are, but not an admin. Or the Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description InviteNotFound: the organization has no such open invite. It may have been used, revoked or have expired */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A request with the same Idempotency-Key is still being processed */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The Idempotency-Key was already used for a different request */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/projects": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Lists the organization’s projects, a page at a time */
        get: {
            parameters: {
                query?: {
                    limit?: number;
                    cursor?: string;
                };
                header?: {
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            items: {
                                id: string;
                                key: string;
                                name: string;
                                seed: string | null;
                                created_at: string;
                                /** @enum {string} */
                                repository_status: "setting_up" | "ready";
                                import: {
                                    max_bytes: number;
                                    allowed_hosts: string[];
                                    attempt: {
                                        id: string;
                                        /** @enum {string} */
                                        status: "running" | "succeeded" | "failed";
                                        phase: ("queued" | "fetching" | "unpacking" | "checking" | "finishing") | null;
                                        url: string | null;
                                        bytes: number;
                                        reason: ("not_a_bundle" | "no_default_branch" | "incomplete_history" | "shallow_history" | "unsupported_object_format" | "damaged" | "too_large" | "too_many_files" | "files_too_large" | "url_imports_off" | "host_not_allowed" | "host_not_found" | "address_not_allowed" | "host_unreachable" | "redirected" | "repository_unavailable" | "empty_repository" | "timed_out" | "replaced" | "server_fault") | null;
                                        message: string | null;
                                        requested_at: string;
                                        ended_at: string | null;
                                    } | null;
                                } | null;
                            }[];
                            next_cursor: string | null;
                        };
                    };
                };
                /** @description The limit or the cursor is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the organization */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        put?: never;
        /** Creates a project in the organization */
        post: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        name: string;
                        key: string;
                        seed?: string;
                        import?: boolean;
                    };
                };
            };
            responses: {
                /** @description Default Response */
                201: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            id: string;
                            key: string;
                            name: string;
                            seed: string | null;
                            created_at: string;
                            /** @enum {string} */
                            repository_status: "setting_up" | "ready";
                            import: {
                                max_bytes: number;
                                allowed_hosts: string[];
                                attempt: {
                                    id: string;
                                    /** @enum {string} */
                                    status: "running" | "succeeded" | "failed";
                                    phase: ("queued" | "fetching" | "unpacking" | "checking" | "finishing") | null;
                                    url: string | null;
                                    bytes: number;
                                    reason: ("not_a_bundle" | "no_default_branch" | "incomplete_history" | "shallow_history" | "unsupported_object_format" | "damaged" | "too_large" | "too_many_files" | "files_too_large" | "url_imports_off" | "host_not_allowed" | "host_not_found" | "address_not_allowed" | "host_unreachable" | "redirected" | "repository_unavailable" | "empty_repository" | "timed_out" | "replaced" | "server_fault") | null;
                                    message: string | null;
                                    requested_at: string;
                                    ended_at: string | null;
                                } | null;
                            } | null;
                        };
                    };
                };
                /** @description The request or its Idempotency-Key is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the selected organization, or the Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization already has a project with that key */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The name or the key is invalid, or the seed is unknown */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/projects/{project_id}/summary": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Describes what the project’s main holds, and whether its pipeline runs its tests
         * @description crewboard reads main after each change, so for a moment this may describe the commit before.
         */
        get: {
            parameters: {
                query?: never;
                header?: {
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    project_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            summary: {
                                files: number;
                                is_partial: boolean;
                                folders: {
                                    path: string;
                                    files: number;
                                    hidden: number;
                                }[];
                                hidden_folders: number;
                                unnamed_folders: number;
                                languages: {
                                    name: string;
                                    percent: number;
                                }[];
                                found_test: {
                                    command: string[];
                                    told_by: string;
                                } | null;
                                found_install: string[] | null;
                                pipeline: {
                                    /** @enum {string} */
                                    source: "default" | "file" | "invalid";
                                    test_commands: string[][];
                                    is_cut: boolean;
                                };
                                readme: {
                                    file: string;
                                    text: string | null;
                                    is_cut: boolean;
                                    left_out: ("link" | "git_lfs" | "not_text" | "too_large" | "empty") | null;
                                } | null;
                                commit: string;
                            } | null;
                            test_advice: {
                                /** @enum {string} */
                                kind: "none" | "add_pipeline" | "pipeline_differs" | "no_tests_found" | "invalid_pipeline";
                                pipeline_file: {
                                    path: string;
                                    text: string;
                                } | null;
                            };
                        };
                    };
                };
                /** @description Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the organization */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization has no project with that ID */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/projects/{project_id}/imports/bundle": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Imports a repository into the project, from a git bundle
         * @description Send the file as application/x-git-bundle, made with `git bundle create project.bundle HEAD main`. Its HEAD, or its only branch, becomes the project's main with its whole history; other branches and tags are left out. A worker checks it after the answer: the project's import shows how that goes, and a failed import can be followed by another. A 503 carries Retry-After.
         */
        post: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    project_id: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/x-git-bundle": string;
                };
            };
            responses: {
                /** @description Default Response */
                202: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            id: string;
                            /** @enum {string} */
                            status: "running" | "succeeded" | "failed";
                            phase: ("queued" | "fetching" | "unpacking" | "checking" | "finishing") | null;
                            url: string | null;
                            bytes: number;
                            reason: ("not_a_bundle" | "no_default_branch" | "incomplete_history" | "shallow_history" | "unsupported_object_format" | "damaged" | "too_large" | "too_many_files" | "files_too_large" | "url_imports_off" | "host_not_allowed" | "host_not_found" | "address_not_allowed" | "host_unreachable" | "redirected" | "repository_unavailable" | "empty_repository" | "timed_out" | "replaced" | "server_fault") | null;
                            message: string | null;
                            requested_at: string;
                            ended_at: string | null;
                        };
                    };
                };
                /** @description The request or its Idempotency-Key is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the selected organization, or the Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization has no such project */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description UploadStalled: the file stopped arriving. */
                408: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description ProjectNotImported: the project was not created to import a repository. RepositoryAlreadyReady: it has its repository. ImportInProgress: another import of it is running. */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description ImportTooLarge: the bundle is larger than the server accepts. */
                413: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description ImportRefused: the bundle cannot be imported; reason and detail say why. IdempotencyKeyReused: the key was already used for a different request. */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description ImportUploadsBusy: the organization is uploading another repository, or the server is taking as many as it may. Try again after Retry-After. */
                503: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/projects/{project_id}/imports/url": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Imports a public repository into the project, from its https address
         * @description Only hosts the operator allowed can be named: the project’s import lists them, and with none this is off. The branch the repository’s HEAD is on becomes the project’s main with its whole history; other branches and tags are left out. A worker connects to the host after the answer: the project’s import shows how that goes, and a failed import can be followed by another.
         */
        post: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    project_id: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        url: string;
                    };
                };
            };
            responses: {
                /** @description Default Response */
                202: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            id: string;
                            /** @enum {string} */
                            status: "running" | "succeeded" | "failed";
                            phase: ("queued" | "fetching" | "unpacking" | "checking" | "finishing") | null;
                            url: string | null;
                            bytes: number;
                            reason: ("not_a_bundle" | "no_default_branch" | "incomplete_history" | "shallow_history" | "unsupported_object_format" | "damaged" | "too_large" | "too_many_files" | "files_too_large" | "url_imports_off" | "host_not_allowed" | "host_not_found" | "address_not_allowed" | "host_unreachable" | "redirected" | "repository_unavailable" | "empty_repository" | "timed_out" | "replaced" | "server_fault") | null;
                            message: string | null;
                            requested_at: string;
                            ended_at: string | null;
                        };
                    };
                };
                /** @description The address cannot be used, and errors says why. Or the Idempotency-Key is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the selected organization, or the Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization has no such project */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description ProjectNotImported: the project was not created to import a repository. RepositoryAlreadyReady: it has its repository. ImportInProgress: another import of it is running. */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description ImportRefused: this server does not import from that host, or from any; reason and detail say why. IdempotencyKeyReused: the key was already used for a different request. */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/projects/{project_id}/bundle": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Downloads the project’s main branch, with its history, as a git bundle
         * @description Holds main and nothing else: no run’s branch, and no tags. Building it runs git on the server, which runners' work goes before, so it may take a while to start; a 503 carries Retry-After.
         */
        get: {
            parameters: {
                query?: never;
                header?: {
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    project_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description The bundle (git bundle format): `git clone <file>` opens it */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/x-git-bundle": string;
                    };
                };
                /** @description Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not come from a signed-in person */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the organization */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization has no such project */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description RepositoryNotReady: the project’s repository is not ready */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description ExportBusy: the server is running as much git as it may. ExportTimedOut: the build ran too long. Try again after Retry-After. */
                503: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/runs/{run_id}/bundle": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Downloads the work of a run as a git bundle
         * @description Holds the run’s branch with its history, and nothing else. Building it runs git on the server, which runners' work goes before, so it may take a while to start; a 503 carries Retry-After.
         */
        get: {
            parameters: {
                query?: never;
                header?: {
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    run_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description The bundle (git bundle format): `git clone <file>` opens it */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/x-git-bundle": string;
                    };
                };
                /** @description Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not come from a signed-in person */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the organization */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description RunNotFound: the organization has no such run. RunHasNoWork: the run changed nothing, or has not pushed yet. */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description ExportBusy: the server is running as much git as it may. ExportTimedOut: the build ran too long. Try again after Retry-After. */
                503: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/projects/{project_id}/tickets": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Lists a project’s tickets, a page at a time
         * @description Crewboard-Event-Seq holds the seq of the organization’s latest event when the page was read: open the live feed with ?after= set to it to miss nothing.
         */
        get: {
            parameters: {
                query?: {
                    limit?: number;
                    cursor?: string;
                };
                header?: {
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    project_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            items: components["schemas"]["Ticket"][];
                            next_cursor: string | null;
                        };
                    };
                };
                /** @description An ID, the limit or the cursor is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the organization */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization has no project with that ID */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        put?: never;
        /**
         * Creates a draft ticket in one of the organization’s projects
         * @description Answers 201 with the new draft. Crewboard-Event-Seq holds the seq of its last event, which is ticket.created unless it has blockers.
         */
        post: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    project_id: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        title: string;
                        description?: string;
                        lane: string;
                        acceptance_criteria?: string[];
                        blocker_ids?: string[];
                        labels?: string[];
                    };
                };
            };
            responses: {
                /** @description Default Response */
                201: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Ticket"];
                    };
                };
                /** @description The request or its Idempotency-Key is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the selected organization, or the Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization has no project with that ID, or the project no ticket with a blocker’s ID */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The ticket or the project would have too many labels */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The title, the description, an acceptance criterion or a label is invalid, the lane is unknown, or the Idempotency-Key was already used for a different request */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Gets one of a project’s tickets
         * @description Answers with the ticket in its current state. ETag holds its revision: send it back as If-Match to edit a draft. Crewboard-Event-Seq holds the seq of the organization’s latest event when it was read: open the live feed with ?after= set to it to miss nothing.
         */
        get: {
            parameters: {
                query?: never;
                header?: {
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    project_id: string;
                    ticket_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Ticket"];
                    };
                };
                /** @description An ID, the limit or the cursor is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the organization */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization has no project, or the project no ticket, with that ID */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        /**
         * Replaces a draft’s text and what it waits for
         * @description Only a draft can be edited: agents work from the text of any other ticket. Everything in the body replaces what the draft has, so a blocker left out is removed. Its labels stay. Send the revision you read as If-Match, and a new Idempotency-Key for each edit. Crewboard-Event-Seq holds the seq of its last event, or, when nothing changed, the seq of the organization’s latest event.
         */
        put: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                    "if-match"?: string;
                };
                path: {
                    org_id: string;
                    project_id: string;
                    ticket_id: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        title: string;
                        description: string;
                        lane: string;
                        acceptance_criteria: string[];
                        blocker_ids: string[];
                    };
                };
            };
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Ticket"];
                    };
                };
                /** @description The request or its Idempotency-Key is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the selected organization, or the Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization has no project with that ID, or the project no such ticket; the detail names the missing ticket */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The ticket is not a draft any more, or a blocker already waits for it; the cycle lists them */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description Someone changed the ticket after it was read. Read it again. */
                412: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A field is invalid, the ticket would wait for itself, or the Idempotency-Key was already used for a different request */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request has no If-Match header */
                428: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/blockers/{blocker_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /**
         * Makes a ticket wait for another ticket of its project
         * @description Answers 200 with the ticket and everything it now waits for. Adding a blocker it already waits for changes nothing and records no event. Crewboard-Event-Seq holds the seq of its event, or, when nothing changed, the seq of the organization’s latest event.
         */
        put: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    project_id: string;
                    ticket_id: string;
                    blocker_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Ticket"];
                    };
                };
                /** @description The request or its Idempotency-Key is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the selected organization, or the Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization has no project with that ID, or the project no such ticket; the detail names the missing ticket */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The ticket would end up waiting for itself through other tickets; the cycle lists them */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The ticket and the blocker are the same ticket, or the Idempotency-Key was already used for a different request */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        post?: never;
        /**
         * Stops a ticket waiting for another ticket
         * @description Answers 200 with the ticket and everything it still waits for. Removing a blocker it does not wait for changes nothing and records no event. Crewboard-Event-Seq holds the seq of its event, or, when nothing changed, the seq of the organization’s latest event.
         */
        delete: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    project_id: string;
                    ticket_id: string;
                    blocker_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Ticket"];
                    };
                };
                /** @description The request or its Idempotency-Key is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the selected organization, or the Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization has no project with that ID, or the project no such ticket; the detail names the missing ticket */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A request with the same Idempotency-Key is still being processed */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The Idempotency-Key was already used for a different request */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/ready": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Marks a draft ready, so that agents start on it
         * @description It starts at once, or when the last ticket it waits for is done. From then on its text cannot change. Send the revision you read as If-Match, and a new Idempotency-Key for each edit. Crewboard-Event-Seq holds the seq of its last event, ticket.marked_ready.
         */
        post: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                    "if-match"?: string;
                };
                path: {
                    org_id: string;
                    project_id: string;
                    ticket_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Ticket"];
                    };
                };
                /** @description The request or its Idempotency-Key is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the selected organization, or the Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization has no project with that ID, or the project no such ticket; the detail names the missing ticket */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The ticket is not a draft any more, or the project’s repository is not ready */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description Someone changed the ticket after it was read. Read it again. */
                412: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The Idempotency-Key was already used for a different request */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request has no If-Match header */
                428: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/labels/{label}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /**
         * Puts a label on a ticket
         * @description Makes the label if no ticket of the project has it yet. Possible in any state of the ticket, and without If-Match: agents never see labels. Crewboard-Event-Seq holds the seq of its ticket.edited event, or, when nothing changed, the seq of the organization’s latest event.
         */
        put: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    project_id: string;
                    ticket_id: string;
                    label: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Ticket"];
                    };
                };
                /** @description The request or its Idempotency-Key is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the selected organization, or the Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization has no project, or the project no ticket, with that ID */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The ticket has 10 labels, or the project 100 */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The label is invalid, or the Idempotency-Key was already used for a different request */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        post?: never;
        /**
         * Takes a label off a ticket
         * @description A label that no ticket has any more is gone. Possible in any state of the ticket, and without If-Match: agents never see labels. Crewboard-Event-Seq holds the seq of its ticket.edited event, or, when nothing changed, the seq of the organization’s latest event.
         */
        delete: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    project_id: string;
                    ticket_id: string;
                    label: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": components["schemas"]["Ticket"];
                    };
                };
                /** @description The request or its Idempotency-Key is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the selected organization, or the Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization has no project, or the project no ticket, with that ID */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A request with the same Idempotency-Key is still being processed */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The label is invalid, or the Idempotency-Key was already used for a different request */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/events": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Lists a ticket’s history, newest first, a page at a time
         * @description The events whose stored ticket_id is the ticket, as the live feed sends them. Crewboard-Event-Seq holds the seq of the organization’s latest event when the page was read: open the live feed with ?after= set to it to miss nothing.
         */
        get: {
            parameters: {
                query?: {
                    limit?: number;
                    cursor?: string;
                };
                header?: {
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    project_id: string;
                    ticket_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            items: {
                                id: string;
                                org_id: string;
                                seq: number;
                                type: string;
                                version: number;
                                /** @enum {boolean} */
                                is_known?: false;
                                occurred_at: string;
                                actor: {
                                    /** @enum {string} */
                                    kind: "user";
                                    user_id: string;
                                } | {
                                    /** @enum {string} */
                                    kind: "system";
                                    component: string;
                                } | {
                                    /** @enum {string} */
                                    kind: "runner";
                                    runner_id: string;
                                } | {
                                    /** @enum {string} */
                                    kind: "agent";
                                    run_id: string;
                                };
                                trace_id: string;
                                payload: {
                                    [key: string]: unknown;
                                };
                            }[];
                            next_cursor: string | null;
                        };
                    };
                };
                /** @description An ID, the limit or the cursor is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the organization */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization has no project, or the project no ticket, with that ID */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/review": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Shows a ticket’s latest review, and the runs that made and checked its work
         * @description Crewboard-Event-Seq holds the seq of the organization’s latest event when it was read.
         */
        get: {
            parameters: {
                query?: never;
                header?: {
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    project_id: string;
                    ticket_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            review: {
                                id: string;
                                ticket_id: string;
                                ticket_key: string;
                                stage: string;
                                /** @enum {string} */
                                status: "open" | "decided" | "closed";
                                run_id: string | null;
                                commit: string;
                                base_commit: string;
                                opened_at: string;
                                decision: {
                                    /** @enum {string} */
                                    kind: "approved" | "changes_requested";
                                    comment: string | null;
                                    decided_by: string;
                                    decided_at: string;
                                } | null;
                                closed_at: string | null;
                            };
                            author: {
                                job_id: string;
                                run_id: string;
                                stage: string;
                                summary: string | null;
                                test: {
                                    /** @enum {string} */
                                    status: "passed" | "failed" | "timed_out" | "not_configured";
                                    exit_code: number | null;
                                    duration_ms: number | null;
                                    output_tail: string | null;
                                } | null;
                            } | null;
                            checks: {
                                job_id: string;
                                run_id: string;
                                stage: string;
                                summary: string | null;
                                test: {
                                    /** @enum {string} */
                                    status: "passed" | "failed" | "timed_out" | "not_configured";
                                    exit_code: number | null;
                                    duration_ms: number | null;
                                    output_tail: string | null;
                                } | null;
                            }[];
                        };
                    };
                };
                /** @description An ID is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not come from a signed-in person */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the organization */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description There is no such project or ticket, or the ticket was never reviewed */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/reviews/{review_id}/diff": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Shows what a review’s commit changed since its base
         * @description Computed with git within a size and time limit. A change over the size limit lists its files without patches. The text is untrusted: show it only as text.
         */
        get: {
            parameters: {
                query?: never;
                header?: {
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    project_id: string;
                    ticket_id: string;
                    review_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            review_id: string;
                            commit: string;
                            base_commit: string;
                            complete: boolean;
                            files: {
                                path: string;
                                previous_path: string | null;
                                added: number | null;
                                removed: number | null;
                                patch: string | null;
                            }[];
                        };
                    };
                };
                /** @description An ID is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not come from a signed-in person */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the organization */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description There is no such project, ticket or review */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description ReviewDiffUnavailable: the repository no longer holds the commits */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description ReviewDiffBusy: the server runs as much git as it may. ReviewDiffTimedOut: git ran too long. Try again after Retry-After. */
                503: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/reviews/{review_id}/approve": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Approves exactly the commit a person reviewed
         * @description Answers 200 with the decided review once it is recorded. Crewboard-Event-Seq holds the seq of its ticket.review_decided event. The pipeline learns of it from the outbox, so the ticket moves on shortly after.
         */
        post: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    project_id: string;
                    ticket_id: string;
                    review_id: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        commit: string;
                    };
                };
            };
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            review: {
                                id: string;
                                ticket_id: string;
                                ticket_key: string;
                                stage: string;
                                /** @enum {string} */
                                status: "open" | "decided" | "closed";
                                run_id: string | null;
                                commit: string;
                                base_commit: string;
                                opened_at: string;
                                decision: {
                                    /** @enum {string} */
                                    kind: "approved" | "changes_requested";
                                    comment: string | null;
                                    decided_by: string;
                                    decided_at: string;
                                } | null;
                                closed_at: string | null;
                            };
                        };
                    };
                };
                /** @description The request or its Idempotency-Key is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the selected organization, or the Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description There is no such project, ticket or review */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description ReviewCommitMismatch: the review is of another commit. ReviewClosed: it is closed, or another decision was made. TicketNotInReview: the ticket left review. */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The Idempotency-Key was already used for a different request */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/reviews/{review_id}/request-changes": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Asks for changes to exactly the commit a person reviewed
         * @description Answers 200 with the decided review once it is recorded. The comment goes to the next build as its notes, never into events. Crewboard-Event-Seq holds the seq of its ticket.review_decided event.
         */
        post: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    project_id: string;
                    ticket_id: string;
                    review_id: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        commit: string;
                        comment: string;
                    };
                };
            };
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            review: {
                                id: string;
                                ticket_id: string;
                                ticket_key: string;
                                stage: string;
                                /** @enum {string} */
                                status: "open" | "decided" | "closed";
                                run_id: string | null;
                                commit: string;
                                base_commit: string;
                                opened_at: string;
                                decision: {
                                    /** @enum {string} */
                                    kind: "approved" | "changes_requested";
                                    comment: string | null;
                                    decided_by: string;
                                    decided_at: string;
                                } | null;
                                closed_at: string | null;
                            };
                        };
                    };
                };
                /** @description The request or its Idempotency-Key is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the selected organization, or the Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description There is no such project, ticket or review */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description ReviewCommitMismatch: the review is of another commit. ReviewClosed: it is closed, or another decision was made. TicketNotInReview: the ticket left review. */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The comment is invalid, or the Idempotency-Key was already used for a different request */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/projects/{project_id}/briefs": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Lists a project’s briefs, newest first, a page at a time */
        get: {
            parameters: {
                query?: {
                    limit?: number;
                    cursor?: string;
                };
                header?: {
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    project_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            items: ({
                                /** @enum {string} */
                                status: "planning";
                                id: string;
                                project_id: string;
                                title: string;
                                text: string;
                                submitted_by: string;
                                submitted_at: string;
                            } | {
                                /** @enum {string} */
                                status: "proposed";
                                id: string;
                                project_id: string;
                                title: string;
                                text: string;
                                submitted_by: string;
                                submitted_at: string;
                                latest_proposal_id: string;
                            } | {
                                /** @enum {string} */
                                status: "approved";
                                id: string;
                                project_id: string;
                                title: string;
                                text: string;
                                submitted_by: string;
                                submitted_at: string;
                                proposal_id: string;
                                decided_by: string;
                                decided_at: string;
                                ticket_ids: string[];
                                tickets: {
                                    id: string;
                                    key: string;
                                }[];
                            } | {
                                /** @enum {string} */
                                status: "rejected";
                                id: string;
                                project_id: string;
                                title: string;
                                text: string;
                                submitted_by: string;
                                submitted_at: string;
                                proposal_id: string;
                                decided_by: string;
                                decided_at: string;
                                reason: string;
                            } | {
                                /** @enum {string} */
                                status: "planning_failed";
                                id: string;
                                project_id: string;
                                title: string;
                                text: string;
                                submitted_by: string;
                                submitted_at: string;
                                failed_at: string;
                            })[];
                            next_cursor: string | null;
                        };
                    };
                };
                /** @description An ID, the limit or the cursor is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not come from a signed-in person */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the organization */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description There is no such project */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        put?: never;
        /**
         * Submits a brief, for a planner run to turn into a plan of tickets
         * @description Answers 201 with the new brief, still planning. Crewboard-Event-Seq holds the seq of its brief.submitted event; a planner run starts from it shortly after.
         */
        post: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    project_id: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        title: string;
                        text: string;
                    };
                };
            };
            responses: {
                /** @description Default Response */
                201: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            /** @enum {string} */
                            status: "planning";
                            id: string;
                            project_id: string;
                            title: string;
                            text: string;
                            submitted_by: string;
                            submitted_at: string;
                        } | {
                            /** @enum {string} */
                            status: "proposed";
                            id: string;
                            project_id: string;
                            title: string;
                            text: string;
                            submitted_by: string;
                            submitted_at: string;
                            latest_proposal_id: string;
                        } | {
                            /** @enum {string} */
                            status: "approved";
                            id: string;
                            project_id: string;
                            title: string;
                            text: string;
                            submitted_by: string;
                            submitted_at: string;
                            proposal_id: string;
                            decided_by: string;
                            decided_at: string;
                            ticket_ids: string[];
                            tickets: {
                                id: string;
                                key: string;
                            }[];
                        } | {
                            /** @enum {string} */
                            status: "rejected";
                            id: string;
                            project_id: string;
                            title: string;
                            text: string;
                            submitted_by: string;
                            submitted_at: string;
                            proposal_id: string;
                            decided_by: string;
                            decided_at: string;
                            reason: string;
                        } | {
                            /** @enum {string} */
                            status: "planning_failed";
                            id: string;
                            project_id: string;
                            title: string;
                            text: string;
                            submitted_by: string;
                            submitted_at: string;
                            failed_at: string;
                        };
                    };
                };
                /** @description The request or its Idempotency-Key is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the selected organization, or the Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization has no project with that ID */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description RepositoryNotReady: the project’s repository is still being set up, or its import failed */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The title or the text is invalid, or the Idempotency-Key was already used for a different request */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/projects/{project_id}/briefs/{brief_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Shows a brief and the planner’s latest proposal
         * @description Crewboard-Event-Seq holds the seq of the organization’s latest event when it was read.
         */
        get: {
            parameters: {
                query?: never;
                header?: {
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    project_id: string;
                    brief_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            brief: {
                                /** @enum {string} */
                                status: "planning";
                                id: string;
                                project_id: string;
                                title: string;
                                text: string;
                                submitted_by: string;
                                submitted_at: string;
                            } | {
                                /** @enum {string} */
                                status: "proposed";
                                id: string;
                                project_id: string;
                                title: string;
                                text: string;
                                submitted_by: string;
                                submitted_at: string;
                                latest_proposal_id: string;
                            } | {
                                /** @enum {string} */
                                status: "approved";
                                id: string;
                                project_id: string;
                                title: string;
                                text: string;
                                submitted_by: string;
                                submitted_at: string;
                                proposal_id: string;
                                decided_by: string;
                                decided_at: string;
                                ticket_ids: string[];
                                tickets: {
                                    id: string;
                                    key: string;
                                }[];
                            } | {
                                /** @enum {string} */
                                status: "rejected";
                                id: string;
                                project_id: string;
                                title: string;
                                text: string;
                                submitted_by: string;
                                submitted_at: string;
                                proposal_id: string;
                                decided_by: string;
                                decided_at: string;
                                reason: string;
                            } | {
                                /** @enum {string} */
                                status: "planning_failed";
                                id: string;
                                project_id: string;
                                title: string;
                                text: string;
                                submitted_by: string;
                                submitted_at: string;
                                failed_at: string;
                            };
                            latest_proposal: {
                                id: string;
                                number: number;
                                run_id: string;
                                proposed_at: string;
                                tickets: {
                                    key: string;
                                    title: string;
                                    description: string;
                                    /** @enum {string} */
                                    lane: "backend" | "frontend" | "infra" | "docs";
                                    blocked_by: string[];
                                }[];
                            } | null;
                            planner_run_id: string | null;
                        };
                    };
                };
                /** @description An ID is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not come from a signed-in person */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the organization */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description There is no such project or brief */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/projects/{project_id}/briefs/{brief_id}/approve": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Approves exactly the plan a person looked at, creating its tickets
         * @description Creates the plan’s tickets and their blockers and makes every ticket Ready, all in one transaction, then answers 200. Crewboard-Event-Seq holds the seq of the last event it recorded. Tickets without blockers start shortly after.
         */
        post: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    project_id: string;
                    brief_id: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        proposal_id: string;
                    };
                };
            };
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            brief: {
                                /** @enum {string} */
                                status: "planning";
                                id: string;
                                project_id: string;
                                title: string;
                                text: string;
                                submitted_by: string;
                                submitted_at: string;
                            } | {
                                /** @enum {string} */
                                status: "proposed";
                                id: string;
                                project_id: string;
                                title: string;
                                text: string;
                                submitted_by: string;
                                submitted_at: string;
                                latest_proposal_id: string;
                            } | {
                                /** @enum {string} */
                                status: "approved";
                                id: string;
                                project_id: string;
                                title: string;
                                text: string;
                                submitted_by: string;
                                submitted_at: string;
                                proposal_id: string;
                                decided_by: string;
                                decided_at: string;
                                ticket_ids: string[];
                                tickets: {
                                    id: string;
                                    key: string;
                                }[];
                            } | {
                                /** @enum {string} */
                                status: "rejected";
                                id: string;
                                project_id: string;
                                title: string;
                                text: string;
                                submitted_by: string;
                                submitted_at: string;
                                proposal_id: string;
                                decided_by: string;
                                decided_at: string;
                                reason: string;
                            } | {
                                /** @enum {string} */
                                status: "planning_failed";
                                id: string;
                                project_id: string;
                                title: string;
                                text: string;
                                submitted_by: string;
                                submitted_at: string;
                                failed_at: string;
                            };
                            ticket_ids: string[];
                        };
                    };
                };
                /** @description The request or its Idempotency-Key is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the selected organization, or the Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description There is no such project, brief or proposal */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description ProposalSuperseded: the planner proposed again since. BriefDecided: the brief was already decided, or has no plan to decide on. */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The Idempotency-Key was already used for a different request */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/projects/{project_id}/briefs/{brief_id}/reject": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Rejects exactly the plan a person looked at
         * @description Final: the brief keeps the reason, and no tickets are created. Crewboard-Event-Seq holds the seq of its plan.rejected event.
         */
        post: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    project_id: string;
                    brief_id: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        proposal_id: string;
                        reason: string;
                    };
                };
            };
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            brief: {
                                /** @enum {string} */
                                status: "planning";
                                id: string;
                                project_id: string;
                                title: string;
                                text: string;
                                submitted_by: string;
                                submitted_at: string;
                            } | {
                                /** @enum {string} */
                                status: "proposed";
                                id: string;
                                project_id: string;
                                title: string;
                                text: string;
                                submitted_by: string;
                                submitted_at: string;
                                latest_proposal_id: string;
                            } | {
                                /** @enum {string} */
                                status: "approved";
                                id: string;
                                project_id: string;
                                title: string;
                                text: string;
                                submitted_by: string;
                                submitted_at: string;
                                proposal_id: string;
                                decided_by: string;
                                decided_at: string;
                                ticket_ids: string[];
                                tickets: {
                                    id: string;
                                    key: string;
                                }[];
                            } | {
                                /** @enum {string} */
                                status: "rejected";
                                id: string;
                                project_id: string;
                                title: string;
                                text: string;
                                submitted_by: string;
                                submitted_at: string;
                                proposal_id: string;
                                decided_by: string;
                                decided_at: string;
                                reason: string;
                            } | {
                                /** @enum {string} */
                                status: "planning_failed";
                                id: string;
                                project_id: string;
                                title: string;
                                text: string;
                                submitted_by: string;
                                submitted_at: string;
                                failed_at: string;
                            };
                            ticket_ids: string[];
                        };
                    };
                };
                /** @description The request or its Idempotency-Key is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the selected organization, or the Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description There is no such project, brief or proposal */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description ProposalSuperseded: the planner proposed again since. BriefDecided: the brief was already decided, or has no plan to decide on. */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The reason is invalid, or the Idempotency-Key was already used for a different request */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/runs/{run_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Shows a run: its jobs, who holds each lease, and where its traces open
         * @description Crewboard-Event-Seq holds the seq of the organization’s latest event when it was read.
         */
        get: {
            parameters: {
                query?: never;
                header?: {
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    run_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            id: string;
                            project_id: string;
                            subject: {
                                /** @enum {string} */
                                kind: "ticket";
                                ticket_id: string;
                                ticket_key: string;
                                ticket_title: string;
                            } | {
                                /** @enum {string} */
                                kind: "brief";
                                brief_id: string;
                            };
                            jobs: ({
                                /** @enum {string} */
                                status: "queued";
                                id: string;
                                stage: string;
                                attempt: number;
                                queued_at: string;
                                trace_url: string | null;
                                waiting_for: string[] | null;
                            } | {
                                /** @enum {string} */
                                status: "leased";
                                id: string;
                                stage: string;
                                attempt: number;
                                queued_at: string;
                                trace_url: string | null;
                                runner: {
                                    id: string;
                                    name: string;
                                };
                                engine: string | null;
                                contract_version: number | null;
                                limits: {
                                    time_minutes: number;
                                    steps: number;
                                    output_mib: number;
                                } | null;
                                leased_at: string | null;
                                lease_expires_at: string;
                            } | {
                                /** @enum {string} */
                                status: "completed";
                                id: string;
                                stage: string;
                                attempt: number;
                                queued_at: string;
                                trace_url: string | null;
                                engine: string | null;
                                contract_version: number | null;
                                /** @enum {string} */
                                outcome: "succeeded" | "failed";
                                failure: {
                                    /** @enum {string} */
                                    reason: "empty_change" | "tests_failed" | "tests_timed_out" | "setup_failed" | "setup_failed_on_change" | "engine_unavailable" | "agent_failed" | "agent_crashed" | "agent_silent" | "agent_message_too_large" | "agent_timed_out" | "time_limit_reached" | "step_limit_reached" | "output_limit_reached" | "agent_stopped" | "stage_not_runnable" | "repository_unavailable" | "repository_too_large" | "secret_in_change" | "branch_too_large" | "invalid_job";
                                    message: string;
                                } | null;
                                permissions: {
                                    allowed: number;
                                    refused: number;
                                } | null;
                                limits: {
                                    time_minutes: number;
                                    steps: number;
                                    output_mib: number;
                                } | null;
                                usage: {
                                    turn_ms: number;
                                    steps: number;
                                    output_bytes: number;
                                    tokens: {
                                        total: number | null;
                                        input: number | null;
                                        cached_input: number | null;
                                        cached_write: number | null;
                                        output: number | null;
                                    } | null;
                                } | null;
                                setup: {
                                    /** @enum {string} */
                                    status: "passed" | "failed" | "timed_out";
                                    exit_code: number | null;
                                    duration_ms: number;
                                    output_tail: string;
                                    refused_addresses: string[];
                                } | null;
                                test: {
                                    /** @enum {string} */
                                    status: "passed" | "failed" | "timed_out";
                                    exit_code: number | null;
                                    duration_ms: number;
                                    output_tail: string;
                                } | null;
                                first_test: {
                                    /** @enum {string} */
                                    status: "passed" | "failed" | "timed_out";
                                    exit_code: number | null;
                                    duration_ms: number;
                                    output_tail: string;
                                } | null;
                                leased_at: string | null;
                                completed_at: string;
                                progress_pruned_at: string | null;
                            } | {
                                /** @enum {string} */
                                status: "abandoned";
                                id: string;
                                stage: string;
                                attempt: number;
                                queued_at: string;
                                trace_url: string | null;
                                engine: string | null;
                                contract_version: number | null;
                                /** @enum {string} */
                                reason: "lease_expired" | "superseded";
                                limits: {
                                    time_minutes: number;
                                    steps: number;
                                    output_mib: number;
                                } | null;
                                leased_at: string | null;
                                abandoned_at: string;
                                progress_pruned_at: string | null;
                            })[];
                        };
                    };
                };
                /** @description An ID or a parameter is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not come from a signed-in person */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the organization */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization has no such run */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/runs/{run_id}/jobs/{job_id}/progress": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Lists a job’s progress after an entry, a page at a time
         * @description Entries are written by an agent: untrusted, show them only as text. For the live view, open the progress stream.
         */
        get: {
            parameters: {
                query?: {
                    after?: number;
                    limit?: number;
                };
                header?: {
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    run_id: string;
                    job_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            items: {
                                seq: number;
                                recorded_at: string;
                                entry: {
                                    /** @enum {string} */
                                    kind: "message";
                                    text: string;
                                } | {
                                    /** @enum {string} */
                                    kind: "thought";
                                    text: string;
                                } | {
                                    /** @enum {string} */
                                    kind: "tool_call";
                                    id: string;
                                    title: string;
                                    /** @enum {string} */
                                    tool: "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "switch_mode" | "other";
                                    /** @enum {string} */
                                    status: "pending" | "in_progress" | "completed" | "failed";
                                } | {
                                    /** @enum {string} */
                                    kind: "permission";
                                    title: string;
                                    /** @enum {string} */
                                    tool: "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "switch_mode" | "other";
                                    /** @enum {string} */
                                    decision: "allowed" | "refused";
                                    reason: ("outside_workspace" | "path_not_allowed" | "file_changes_not_allowed" | "commands_not_allowed" | "network_not_allowed" | "unknown_kind" | "no_allow_once") | null;
                                } | {
                                    /** @enum {string} */
                                    kind: "plan";
                                    entries: {
                                        content: string;
                                        /** @enum {string} */
                                        status: "pending" | "in_progress" | "completed";
                                        /** @enum {string} */
                                        priority: "high" | "medium" | "low";
                                    }[];
                                };
                            }[];
                            last_seq: number;
                            job_ended: boolean;
                        };
                    };
                };
                /** @description An ID or a parameter is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not come from a signed-in person */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the organization */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization has no such run, or the run no such job */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/runner-pairings": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Lists the requests to pair that a member may approve now
         * @description At most 20, oldest first. A request’s code is never listed: only the runner’s log shows it.
         */
        get: {
            parameters: {
                query?: never;
                header?: {
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            items: {
                                id: string;
                                name: string;
                                requested_at: string;
                                expires_at: string;
                            }[];
                        };
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the organization */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        put?: never;
        /**
         * A runner asks to pair with the organization
         * @description Needs no credential. The runner shows the code in its log and keeps the poll secret; an admin approves by typing the code. The request expires after 10 minutes. Each client may ask 10 times in 10 minutes, and an organization holds at most 20 waiting requests.
         */
        post: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    org_id: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        name: string;
                        engines?: string[];
                    };
                };
            };
            responses: {
                /** @description Default Response */
                201: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            pairing_id: string;
                            code: string;
                            poll_secret: string;
                            expires_at: string;
                            poll_interval_seconds: number;
                        };
                    };
                };
                /** @description There is no organization with this ID */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The name, or the name of an engine, is invalid */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description Too many requests to pair, from this client or waiting in the organization */
                429: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/runner-pairings/{pairing_id}/claim": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * A runner collects its credential once its request is approved
         * @description Send the poll secret as a bearer token. Answers 202 until an admin approves, then 200 with the credential, once; it is never shown again.
         */
        post: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    org_id: string;
                    pairing_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            runner_id: string;
                            credential: string;
                        };
                    };
                };
                /** @description Default Response */
                202: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            /** @enum {string} */
                            status: "waiting";
                        };
                    };
                };
                /** @description No such request, or the poll secret does not match it */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The runner already collected its credential */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request expired */
                410: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/runner-pairings/{pairing_id}/approve": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Approves a runner by the code in its log
         * @description A signed-in admin types the code the runner printed; the list of requests never shows it. After 5 wrong codes the request can no longer be approved.
         */
        post: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    pairing_id: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        code: string;
                    };
                };
            };
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            id: string;
                            name: string;
                            requested_at: string;
                            expires_at: string;
                            approved_at: string;
                        };
                    };
                };
                /** @description The request or its Idempotency-Key is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the selected organization, or the Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization has no such request */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request was approved or claimed already, or too many wrong codes were typed */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request expired */
                410: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The code is not the one in the runner’s log, or the Idempotency-Key was used for another request */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/runners/{runner_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        /**
         * Revokes a runner
         * @description Its credential stops working on its next request. Crewboard-Event-Seq holds the seq of its runner.revoked event.
         */
        delete: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    runner_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                204: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content?: never;
                };
                /** @description The request or its Idempotency-Key is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the selected organization, or the Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization has no such runner, or it was revoked already */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A request with the same Idempotency-Key is still being processed */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The Idempotency-Key was already used for a different request */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/runners": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Lists the organization’s runners, a page at a time
         * @description Revoked runners are left out.
         */
        get: {
            parameters: {
                query?: {
                    limit?: number;
                    cursor?: string;
                };
                header?: {
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            items: {
                                id: string;
                                name: string;
                                /** @enum {string} */
                                status: "working" | "idle" | "offline";
                                current_job: {
                                    id: string;
                                    project_id: string;
                                    ticket_id: string;
                                    ticket_key: string;
                                    ticket_title: string;
                                    stage: string;
                                    lease_expires_at: string;
                                } | null;
                                engines: string[];
                                downloads_dependencies: boolean | null;
                                problem: "sandbox_outdated" | null;
                                last_seen_at: string;
                                paired_at: string;
                                approved_by: string;
                            }[];
                            next_cursor: string | null;
                        };
                    };
                };
                /** @description The limit or the cursor is invalid */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the organization */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/runners/me": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Tells a runner who it is, and records that it was seen
         * @description For runners only: send the runner credential as a bearer token. A session cookie is ignored.
         */
        get: {
            parameters: {
                query?: never;
                header?: never;
                path: {
                    org_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            id: string;
                            name: string;
                        };
                    };
                };
                /** @description No valid runner credential for this organization */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/stage-jobs/claim": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * A runner claims the oldest stage job waiting to run
         * @description For runners only: send the runner credential as a bearer token. A session cookie is ignored. The job is one whose role the runner has an engine for, by the organization’s agent profile. Answers 204 when none is waiting. Otherwise the job is the runner's until its lease runs out; Crewboard-Event-Seq holds the seq of its stage_job.claimed event.
         */
        post: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                };
                cookie?: never;
            };
            requestBody?: {
                content: {
                    "application/json": {
                        engines?: string[];
                        downloads_dependencies?: boolean;
                        /** @enum {string} */
                        problem?: "sandbox_outdated";
                        beside_turn_ms?: number;
                    };
                };
            };
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            job: {
                                id: string;
                                project_id: string;
                                /** @enum {string} */
                                kind: "ticket" | "brief";
                                ticket_id: string | null;
                                brief_id: string | null;
                                run_id: string;
                                stage: string;
                                attempt: number;
                                engine: string;
                                contract: {
                                    version: number;
                                    instructions: string;
                                    permissions: {
                                        change_files: boolean;
                                        run_commands: boolean;
                                        use_network: boolean;
                                    };
                                };
                                base_commit: string;
                                base_run_id: string | null;
                                limits: {
                                    time_minutes: number;
                                    steps: number;
                                    output_mib: number;
                                };
                                base_tests_passed: boolean;
                                traceparent: string | null;
                            };
                            lease: {
                                fencing_token: number;
                                expires_at: string;
                                lease_duration_ms: number;
                            };
                        };
                    };
                };
                /** @description Default Response */
                204: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content?: never;
                };
                /** @description The request or its Idempotency-Key is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description No valid runner credential for this organization */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A request with the same Idempotency-Key is still being processed */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The name of an engine is invalid, or the Idempotency-Key was used for another request */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/stage-jobs/{job_id}/renew": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * A runner extends its lease on a job it is working on
         * @description For runners only: send the runner credential as a bearer token. A session cookie is ignored. The lease lasts lease_duration_ms from now. Records no event.
         */
        post: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    job_id: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        fencing_token: number;
                    };
                };
            };
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            lease: {
                                fencing_token: number;
                                expires_at: string;
                                lease_duration_ms: number;
                            };
                        };
                    };
                };
                /** @description The request or its Idempotency-Key is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description No valid runner credential for this organization */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization has no such stage job */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description StaleLease: another runner holds the job now. LeaseExpired: the lease ran out. Stop work on the job either way. */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The Idempotency-Key was already used for a different request */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/stage-jobs/{job_id}/release": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * A runner gives a job back unfinished, for another runner to claim
         * @description For runners only: send the runner credential as a bearer token. A session cookie is ignored. Crewboard-Event-Seq holds the seq of its stage_job.released event.
         */
        post: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    job_id: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        fencing_token: number;
                        /** @enum {string} */
                        reason: "shutdown" | "runner_error";
                    };
                };
            };
            responses: {
                /** @description Default Response */
                204: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content?: never;
                };
                /** @description The request or its Idempotency-Key is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description No valid runner credential for this organization */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization has no such stage job */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description StaleLease: another runner holds the job now. LeaseExpired: the lease ran out. Stop work on the job either way. */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The Idempotency-Key was already used for a different request */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/stage-jobs/{job_id}/complete": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * A runner finishes a job with its outcome and what the run produced
         * @description For runners only: send the runner credential as a bearer token. A session cookie is ignored. A run that succeeded names its change, which must be the tip of its pushed branch, and its passed (or not configured) test; its change is null only when it checked the ticket's work and found nothing to change. A run that failed names a reason, and its change and test when it got that far: an empty change is empty_change, a failed test tests_failed, never succeeded. Crewboard-Event-Seq holds the seq of its stage_job.completed event.
         */
        post: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    job_id: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        fencing_token: number;
                        /** @enum {string} */
                        outcome: "succeeded";
                        change: {
                            commit: string;
                            diff: {
                                files_changed: number;
                                insertions: number;
                                deletions: number;
                            };
                        } | null;
                        test: {
                            /** @enum {string} */
                            status: "not_configured";
                        } | {
                            /** @enum {string} */
                            status: "passed";
                            duration_ms: number;
                            output_tail: string;
                        };
                        permissions?: {
                            allowed: number;
                            refused: number;
                        };
                        usage?: {
                            turn_ms: number;
                            steps: number;
                            output_bytes: number;
                            tokens: {
                                total: number | null;
                                input: number | null;
                                cached_input: number | null;
                                cached_write: number | null;
                                output: number | null;
                            } | null;
                        };
                        setup?: {
                            /** @enum {string} */
                            status: "passed";
                            duration_ms: number;
                        } | {
                            /** @enum {string} */
                            status: "failed";
                            exit_code: number | null;
                            duration_ms: number;
                            output_tail: string;
                            refused_addresses: string[];
                        } | {
                            /** @enum {string} */
                            status: "timed_out";
                            duration_ms: number;
                            output_tail: string;
                            refused_addresses: string[];
                        };
                        first_test?: {
                            /** @enum {string} */
                            status: "timed_out";
                            duration_ms: number;
                            output_tail: string;
                        } | {
                            /** @enum {string} */
                            status: "failed";
                            exit_code: number | null;
                            duration_ms: number;
                            output_tail: string;
                        };
                    } | {
                        fencing_token: number;
                        /** @enum {string} */
                        outcome: "failed";
                        /** @enum {string} */
                        reason: "empty_change" | "tests_failed" | "tests_timed_out" | "setup_failed" | "setup_failed_on_change" | "engine_unavailable" | "agent_failed" | "agent_crashed" | "agent_silent" | "agent_message_too_large" | "agent_timed_out" | "time_limit_reached" | "step_limit_reached" | "output_limit_reached" | "agent_stopped" | "stage_not_runnable" | "repository_unavailable" | "repository_too_large" | "secret_in_change" | "branch_too_large" | "invalid_job";
                        message: string;
                        change: {
                            commit: string;
                            diff: {
                                files_changed: number;
                                insertions: number;
                                deletions: number;
                            };
                        } | null;
                        test: ({
                            /** @enum {string} */
                            status: "not_configured";
                        } | {
                            /** @enum {string} */
                            status: "passed";
                            duration_ms: number;
                            output_tail: string;
                        } | {
                            /** @enum {string} */
                            status: "timed_out";
                            duration_ms: number;
                            output_tail: string;
                        } | {
                            /** @enum {string} */
                            status: "failed";
                            exit_code: number | null;
                            duration_ms: number;
                            output_tail: string;
                        }) | null;
                        permissions?: {
                            allowed: number;
                            refused: number;
                        };
                        usage?: {
                            turn_ms: number;
                            steps: number;
                            output_bytes: number;
                            tokens: {
                                total: number | null;
                                input: number | null;
                                cached_input: number | null;
                                cached_write: number | null;
                                output: number | null;
                            } | null;
                        };
                        setup?: {
                            /** @enum {string} */
                            status: "passed";
                            duration_ms: number;
                        } | {
                            /** @enum {string} */
                            status: "failed";
                            exit_code: number | null;
                            duration_ms: number;
                            output_tail: string;
                            refused_addresses: string[];
                        } | {
                            /** @enum {string} */
                            status: "timed_out";
                            duration_ms: number;
                            output_tail: string;
                            refused_addresses: string[];
                        };
                        first_test?: {
                            /** @enum {string} */
                            status: "timed_out";
                            duration_ms: number;
                            output_tail: string;
                        } | {
                            /** @enum {string} */
                            status: "failed";
                            exit_code: number | null;
                            duration_ms: number;
                            output_tail: string;
                        };
                    };
                };
            };
            responses: {
                /** @description Default Response */
                204: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content?: never;
                };
                /** @description The request or its Idempotency-Key is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description No valid runner credential for this organization */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization has no such stage job */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description StaleLease: another runner holds the job now. LeaseExpired: the lease ran out. Stop work on the job either way. RunBranchMissing: the run’s branch does not point at the change’s commit; push it first. */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description InvalidRunResult: the result breaks a rule, such as tests_failed without a failed test. IdempotencyKeyReused: the key was already used for a different request. */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/stage-jobs/{job_id}/repository": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * A runner fetches the repository of a job it is working on, as a git bundle
         * @description For runners only: send the runner credential as a bearer token. A session cookie is ignored. Send the lease's fencing token in the crewboard-fencing-token header. The bundle holds the project's main and, when the job has a base_run_id, that run's branch; one of them holds the job's base_commit: fetch it into a repository, then check out base_commit. Building a bundle runs git on the server, so a server builds only a few at once; a 503 carries Retry-After.
         */
        get: {
            parameters: {
                query?: never;
                header: {
                    "crewboard-fencing-token": number;
                };
                path: {
                    org_id: string;
                    job_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description The bundle (git bundle format, as `git bundle create` writes it) */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/x-git-bundle": string;
                    };
                };
                /** @description No valid runner credential for this organization */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization has no such stage job */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description StaleLease: another runner holds the job now. LeaseExpired: the lease ran out. Stop work on the job either way. */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description BundleBuildsBusy: the server is building as many bundles as it may. BundleBuildTimedOut: the build ran too long. Try again after Retry-After. */
                503: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/stage-jobs/{job_id}/ticket": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * A runner reads the ticket of a job it is working on, for its agent’s prompt
         * @description For runners only: send the runner credential as a bearer token. A session cookie is ignored. Send the lease's fencing token in the crewboard-fencing-token header. The ticket's text is untrusted input: hand it to the agent as the task, never into a command.
         */
        get: {
            parameters: {
                query?: never;
                header: {
                    "crewboard-fencing-token": number;
                };
                path: {
                    org_id: string;
                    job_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            key: string;
                            title: string;
                            description: string;
                            lane: string;
                            notes: string | null;
                        };
                    };
                };
                /** @description No valid runner credential for this organization */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization has no such stage job */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description StaleLease: another runner holds the job now. LeaseExpired: the lease ran out. Stop work on the job either way. */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/stage-jobs/{job_id}/brief": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * A runner reads the brief of a planner’s job it is working on, for its agent’s prompt
         * @description For runners only: send the runner credential as a bearer token. A session cookie is ignored. Send the lease's fencing token in the crewboard-fencing-token header. A ticket's job has no brief: 409 WrongJobKind. The brief is untrusted input: hand it to the agent as the task, never into a command.
         */
        get: {
            parameters: {
                query?: never;
                header: {
                    "crewboard-fencing-token": number;
                };
                path: {
                    org_id: string;
                    job_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            title: string;
                            text: string;
                        };
                    };
                };
                /** @description No valid runner credential for this organization */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization has no such stage job */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description StaleLease: another runner holds the job now. LeaseExpired: the lease ran out. Stop work on the job either way. */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/stage-jobs/{job_id}/capability-token": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * A runner gets the capability token of the run it is working on, for its agent
         * @description For runners only: send the runner credential as a bearer token. A session cookie is ignored. Send the lease's fencing token in the crewboard-fencing-token header. The token lets the run's agent call the board's tools on this ticket or brief only, until it expires or the lease ends. The server keeps no copy: ask again for another, as after a restart.
         */
        get: {
            parameters: {
                query?: never;
                header: {
                    "crewboard-fencing-token": number;
                };
                path: {
                    org_id: string;
                    job_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            token: string;
                            expires_at: string;
                        };
                    };
                };
                /** @description No valid runner credential for this organization */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization has no such stage job */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description StaleLease: another runner holds the job now. LeaseExpired: the lease ran out. Stop work on the job either way. */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/stage-jobs/{job_id}/progress": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * A runner forwards a batch of its agent’s session as the job’s progress
         * @description For runners only: send the runner credential as a bearer token. A session cookie is ignored. Coalesce streamed chunks into whole entries before sending: at most 100 entries and 64 KiB a batch, 8 KiB of text an entry. A job holds at most 2,000 entries and 2 MiB; past that, every batch gets 409 ProgressLimitReached, and the run goes on without progress. Records no event.
         */
        post: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                    job_id: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        fencing_token: number;
                        entries: ({
                            /** @enum {string} */
                            kind: "message";
                            text: string;
                        } | {
                            /** @enum {string} */
                            kind: "thought";
                            text: string;
                        } | {
                            /** @enum {string} */
                            kind: "tool_call";
                            id: string;
                            title: string;
                            /** @enum {string} */
                            tool: "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "switch_mode" | "other";
                            /** @enum {string} */
                            status: "pending" | "in_progress" | "completed" | "failed";
                        } | {
                            /** @enum {string} */
                            kind: "permission";
                            title: string;
                            /** @enum {string} */
                            tool: "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "switch_mode" | "other";
                            /** @enum {string} */
                            decision: "allowed" | "refused";
                            reason: ("outside_workspace" | "path_not_allowed" | "file_changes_not_allowed" | "commands_not_allowed" | "network_not_allowed" | "unknown_kind" | "no_allow_once") | null;
                        } | {
                            /** @enum {string} */
                            kind: "plan";
                            entries: {
                                content: string;
                                /** @enum {string} */
                                status: "pending" | "in_progress" | "completed";
                                /** @enum {string} */
                                priority: "high" | "medium" | "low";
                            }[];
                        })[];
                    };
                };
            };
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            stored: number;
                        };
                    };
                };
                /** @description The request or its Idempotency-Key is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description No valid runner credential for this organization */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization has no such stage job */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description StaleLease: another runner holds the job now. LeaseExpired: the lease ran out. Stop work on the job either way. ProgressLimitReached: the job holds as much progress as it may. */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The Idempotency-Key was already used for a different request */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/stage-jobs/{job_id}/branch": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /**
         * A runner pushes its run’s branch as a git bundle
         * @description For runners only: send the runner credential as a bearer token. A session cookie is ignored. Send the lease's fencing token in the crewboard-fencing-token header and the bundle as application/x-git-bundle: exactly one ref, refs/heads/crewboard/<ticket_id>/<run_id>, needing only the job's base commit, with commits by crewboard only and no merges. The server checks it and points the run's branch at its tip, which it answers; then complete the job with that commit. Importing runs git on the server, so a 503 carries Retry-After.
         */
        put: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                    "crewboard-fencing-token": number;
                };
                path: {
                    org_id: string;
                    job_id: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/x-git-bundle": string;
                };
            };
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            commit: string;
                        };
                    };
                };
                /** @description The request or its Idempotency-Key is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description No valid runner credential for this organization */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization has no such stage job */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description StaleLease: another runner holds the job now. LeaseExpired: the lease ran out. Stop work on the job either way. */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description RunBranchTooLarge: the bundle is larger than the server accepts. */
                413: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description RunBranchRefused: the bundle is not a branch this job may push; detail says why. IdempotencyKeyReused: the key was already used for a different request. */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description RunBranchImportBusy or RunBranchImportTimedOut: try again after Retry-After. */
                503: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/agent-profile": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Shows which engines may fill each role, and what a run of it may use
         * @description ETag holds the revision: send it back as If-Match to edit. Engines are names; only a runner knows what each one starts.
         */
        get: {
            parameters: {
                query?: never;
                header?: {
                    "crewboard-org-id"?: string;
                };
                path: {
                    org_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            planner: string[];
                            builder: string[];
                            qa: string[];
                            revision: number;
                            limits: {
                                planner: {
                                    time_minutes: number;
                                    steps: number;
                                    output_mib: number;
                                };
                                builder: {
                                    time_minutes: number;
                                    steps: number;
                                    output_mib: number;
                                };
                                qa: {
                                    time_minutes: number;
                                    steps: number;
                                    output_mib: number;
                                };
                            };
                        };
                    };
                };
                /** @description Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not come from a signed-in person */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the organization */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        /**
         * Replaces which engines may fill each role, and what a run of it may use
         * @description Send the ETag the profile was read with as If-Match, and a new Idempotency-Key for each edit. Jobs already waiting follow the new profile. Crewboard-Event-Seq holds the seq of its agent_profile.updated event.
         */
        put: {
            parameters: {
                query?: never;
                header: {
                    "idempotency-key": string;
                    "crewboard-org-id"?: string;
                    "if-match"?: string;
                };
                path: {
                    org_id: string;
                };
                cookie?: never;
            };
            requestBody: {
                content: {
                    "application/json": {
                        planner: string[];
                        builder: string[];
                        qa: string[];
                        limits?: {
                            planner: {
                                time_minutes: number;
                                steps: number;
                                output_mib: number;
                            };
                            builder: {
                                time_minutes: number;
                                steps: number;
                                output_mib: number;
                            };
                            qa: {
                                time_minutes: number;
                                steps: number;
                                output_mib: number;
                            };
                        };
                    };
                };
            };
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            planner: string[];
                            builder: string[];
                            qa: string[];
                            revision: number;
                            limits: {
                                planner: {
                                    time_minutes: number;
                                    steps: number;
                                    output_mib: number;
                                };
                                builder: {
                                    time_minutes: number;
                                    steps: number;
                                    output_mib: number;
                                };
                                qa: {
                                    time_minutes: number;
                                    steps: number;
                                    output_mib: number;
                                };
                            };
                        };
                    };
                };
                /** @description The request or its Idempotency-Key is invalid, or Crewboard-Org-Id names another organization */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request does not say who sent it */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The caller is not a member of the selected organization, or the Origin is not allowed */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A request with the same Idempotency-Key is still being processed */
                409: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description Someone edited the profile after it was read. Read it again. */
                412: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A role has no engine, too many or one twice, a name is invalid, a limit is out of its range, or the Idempotency-Key was used for another request */
                422: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The request has no If-Match header */
                428: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/seeds": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * The seeds a new project’s repository can start from
         * @description A project that names none of them starts with an empty repository instead.
         */
        get: {
            parameters: {
                query?: never;
                header?: never;
                path?: never;
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description Default Response */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/json": {
                            items: {
                                name: string;
                                title: string;
                                description: string;
                            }[];
                        };
                    };
                };
                /** @description Nobody is signed in */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/runs/{run_id}/jobs/{job_id}/progress/stream": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Streams a job’s progress, live, as server-sent events
         * @description Each event's `id` is the entry's `seq` and its `data` is the entry as JSON, written by an agent: untrusted, show it only as text. Starts after `Last-Event-ID`, else after `after`, else at the job's first entry. Once the job has ended and every entry is sent, an `event: done` arrives and the stream closes. Only members may read it. A comment line arrives at least every heartbeat interval.
         */
        get: {
            parameters: {
                query?: {
                    after?: string;
                };
                header?: {
                    "last-event-id"?: string;
                };
                path: {
                    org_id: string;
                    run_id: string;
                    job_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description A stream of server-sent events */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "text/event-stream": string;
                    };
                };
                /** @description An ID or the start position is invalid */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description Nobody is signed in */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The signed-in person is not a member of the organization */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The organization has no such run, or the run no such job */
                404: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/orgs/{org_id}/events/stream": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Streams the organization's events, live, as server-sent events
         * @description Each event's `id` is its `seq` and its `data` is the event envelope as JSON, upcast to the latest version of its type. Starts after `Last-Event-ID`, else after `after`, else after the organization's latest event. Only members may read it. A comment line arrives at least every heartbeat interval, so an idle connection stays open.
         */
        get: {
            parameters: {
                query?: {
                    after?: string;
                };
                header?: {
                    "last-event-id"?: string;
                };
                path: {
                    org_id: string;
                };
                cookie?: never;
            };
            requestBody?: never;
            responses: {
                /** @description A stream of server-sent events */
                200: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "text/event-stream": string;
                    };
                };
                /** @description The organization ID or the start position is invalid */
                400: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description Nobody is signed in */
                401: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description The signed-in person is not a member of the organization */
                403: {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem with the request */
                "4XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
                /** @description A problem on the server */
                "5XX": {
                    headers: {
                        [name: string]: unknown;
                    };
                    content: {
                        "application/problem+json": components["schemas"]["Problem"];
                    };
                };
            };
        };
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
}
export type webhooks = Record<string, never>;
export interface components {
    schemas: {
        Problem: {
            type: string;
            title: string;
            status: number;
            detail: string;
            instance?: string;
            request_id: string;
            code?: string;
        } & {
            [key: string]: unknown;
        };
        Ticket: {
            /** @enum {string} */
            status: "draft";
            id: string;
            /** @description What people call it: its project’s key and its number in the project, such as DEMO-12. It never changes and is never used again; numbers can be left out. Requests name a ticket by its id. */
            key: string;
            project_id: string;
            title: string;
            /** @description May be empty. */
            description: string;
            /**
             * @description The kind of work the ticket needs. QA is not a lane but a stage of every pipeline.
             * @enum {string}
             */
            lane: "backend" | "frontend" | "infra" | "docs";
            /** @description What must be true of the finished work, in order. Untrusted text. It may be empty. */
            acceptance_criteria: string[];
            /** @description The project’s labels it has, for sorting the board. Agents never see them. */
            labels: string[];
            /** @description One more with every edit of a draft. Send it as If-Match, in double quotes, to edit the draft or mark it ready. */
            revision: number;
            /** @description When the ticket was created. UTC, ISO 8601. */
            created_at: string;
            /** @description The tickets of the same project this one waits for, oldest first. It starts only once all are done. Empty when it waits for none. */
            blocker_ids: string[];
        } | {
            /** @enum {string} */
            status: "ready";
            id: string;
            /** @description What people call it: its project’s key and its number in the project, such as DEMO-12. It never changes and is never used again; numbers can be left out. Requests name a ticket by its id. */
            key: string;
            project_id: string;
            title: string;
            /** @description May be empty. */
            description: string;
            /**
             * @description The kind of work the ticket needs. QA is not a lane but a stage of every pipeline.
             * @enum {string}
             */
            lane: "backend" | "frontend" | "infra" | "docs";
            /** @description What must be true of the finished work, in order. Untrusted text. It may be empty. */
            acceptance_criteria: string[];
            /** @description The project’s labels it has, for sorting the board. Agents never see them. */
            labels: string[];
            /** @description One more with every edit of a draft. Send it as If-Match, in double quotes, to edit the draft or mark it ready. */
            revision: number;
            /** @description When the ticket was created. UTC, ISO 8601. */
            created_at: string;
            /** @description The tickets of the same project this one waits for, oldest first. It starts only once all are done. Empty when it waits for none. */
            blocker_ids: string[];
            /** @description When it became ready. UTC, ISO 8601. */
            ready_at: string;
        } | {
            /** @enum {string} */
            status: "in_progress";
            id: string;
            /** @description What people call it: its project’s key and its number in the project, such as DEMO-12. It never changes and is never used again; numbers can be left out. Requests name a ticket by its id. */
            key: string;
            project_id: string;
            title: string;
            /** @description May be empty. */
            description: string;
            /**
             * @description The kind of work the ticket needs. QA is not a lane but a stage of every pipeline.
             * @enum {string}
             */
            lane: "backend" | "frontend" | "infra" | "docs";
            /** @description What must be true of the finished work, in order. Untrusted text. It may be empty. */
            acceptance_criteria: string[];
            /** @description The project’s labels it has, for sorting the board. Agents never see them. */
            labels: string[];
            /** @description One more with every edit of a draft. Send it as If-Match, in double quotes, to edit the draft or mark it ready. */
            revision: number;
            /** @description When the ticket was created. UTC, ISO 8601. */
            created_at: string;
            /** @description The tickets of the same project this one waits for, oldest first. It starts only once all are done. Empty when it waits for none. */
            blocker_ids: string[];
            /** @description The build run working on it. */
            run_id: string;
            /** @description When the run started. UTC, ISO 8601. */
            started_at: string;
            /** @description Set while its run waits for a runner to take it; null once one has. */
            waiting: {
                /** @description The engines that may run it, when no paired runner has any of them, else null. */
                engines: string[] | null;
            } | null;
        } | {
            /** @enum {string} */
            status: "in_qa";
            id: string;
            /** @description What people call it: its project’s key and its number in the project, such as DEMO-12. It never changes and is never used again; numbers can be left out. Requests name a ticket by its id. */
            key: string;
            project_id: string;
            title: string;
            /** @description May be empty. */
            description: string;
            /**
             * @description The kind of work the ticket needs. QA is not a lane but a stage of every pipeline.
             * @enum {string}
             */
            lane: "backend" | "frontend" | "infra" | "docs";
            /** @description What must be true of the finished work, in order. Untrusted text. It may be empty. */
            acceptance_criteria: string[];
            /** @description The project’s labels it has, for sorting the board. Agents never see them. */
            labels: string[];
            /** @description One more with every edit of a draft. Send it as If-Match, in double quotes, to edit the draft or mark it ready. */
            revision: number;
            /** @description When the ticket was created. UTC, ISO 8601. */
            created_at: string;
            /** @description The tickets of the same project this one waits for, oldest first. It starts only once all are done. Empty when it waits for none. */
            blocker_ids: string[];
            /** @description The QA run checking it. */
            run_id: string;
            /** @description When QA started. UTC, ISO 8601. */
            qa_started_at: string;
            /** @description Set while its run waits for a runner to take it; null once one has. */
            waiting: {
                /** @description The engines that may run it, when no paired runner has any of them, else null. */
                engines: string[] | null;
            } | null;
        } | {
            /** @enum {string} */
            status: "in_review";
            id: string;
            /** @description What people call it: its project’s key and its number in the project, such as DEMO-12. It never changes and is never used again; numbers can be left out. Requests name a ticket by its id. */
            key: string;
            project_id: string;
            title: string;
            /** @description May be empty. */
            description: string;
            /**
             * @description The kind of work the ticket needs. QA is not a lane but a stage of every pipeline.
             * @enum {string}
             */
            lane: "backend" | "frontend" | "infra" | "docs";
            /** @description What must be true of the finished work, in order. Untrusted text. It may be empty. */
            acceptance_criteria: string[];
            /** @description The project’s labels it has, for sorting the board. Agents never see them. */
            labels: string[];
            /** @description One more with every edit of a draft. Send it as If-Match, in double quotes, to edit the draft or mark it ready. */
            revision: number;
            /** @description When the ticket was created. UTC, ISO 8601. */
            created_at: string;
            /** @description The tickets of the same project this one waits for, oldest first. It starts only once all are done. Empty when it waits for none. */
            blocker_ids: string[];
            /** @description When review was requested. UTC, ISO 8601. */
            review_requested_at: string;
        } | {
            /** @enum {string} */
            status: "done";
            id: string;
            /** @description What people call it: its project’s key and its number in the project, such as DEMO-12. It never changes and is never used again; numbers can be left out. Requests name a ticket by its id. */
            key: string;
            project_id: string;
            title: string;
            /** @description May be empty. */
            description: string;
            /**
             * @description The kind of work the ticket needs. QA is not a lane but a stage of every pipeline.
             * @enum {string}
             */
            lane: "backend" | "frontend" | "infra" | "docs";
            /** @description What must be true of the finished work, in order. Untrusted text. It may be empty. */
            acceptance_criteria: string[];
            /** @description The project’s labels it has, for sorting the board. Agents never see them. */
            labels: string[];
            /** @description One more with every edit of a draft. Send it as If-Match, in double quotes, to edit the draft or mark it ready. */
            revision: number;
            /** @description When the ticket was created. UTC, ISO 8601. */
            created_at: string;
            /** @description The tickets of the same project this one waits for, oldest first. It starts only once all are done. Empty when it waits for none. */
            blocker_ids: string[];
            /** @description The person who approved it. */
            approved_by: string;
            /** @description When it was approved. UTC, ISO 8601. */
            done_at: string;
        } | {
            /** @enum {string} */
            status: "blocked";
            id: string;
            /** @description What people call it: its project’s key and its number in the project, such as DEMO-12. It never changes and is never used again; numbers can be left out. Requests name a ticket by its id. */
            key: string;
            project_id: string;
            title: string;
            /** @description May be empty. */
            description: string;
            /**
             * @description The kind of work the ticket needs. QA is not a lane but a stage of every pipeline.
             * @enum {string}
             */
            lane: "backend" | "frontend" | "infra" | "docs";
            /** @description What must be true of the finished work, in order. Untrusted text. It may be empty. */
            acceptance_criteria: string[];
            /** @description The project’s labels it has, for sorting the board. Agents never see them. */
            labels: string[];
            /** @description One more with every edit of a draft. Send it as If-Match, in double quotes, to edit the draft or mark it ready. */
            revision: number;
            /** @description When the ticket was created. UTC, ISO 8601. */
            created_at: string;
            /** @description The tickets of the same project this one waits for, oldest first. It starts only once all are done. Empty when it waits for none. */
            blocker_ids: string[];
            /** @description Why it is blocked. */
            reason: string;
            /** @description When it was blocked. UTC, ISO 8601. */
            blocked_at: string;
        };
    };
    responses: never;
    parameters: never;
    requestBodies: never;
    headers: never;
    pathItems: never;
}
export type $defs = Record<string, never>;
export type operations = Record<string, never>;
