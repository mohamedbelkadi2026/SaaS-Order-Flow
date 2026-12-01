import axios from "axios";

// This carrier owns its HTTP defaults and interceptors. Never put account
// credentials here: they belong to each individual request, including retries.
// Keep payloads, endpoints, TLS policy and timeouts at the existing call sites.
export const nearyaHttp = axios.create();
