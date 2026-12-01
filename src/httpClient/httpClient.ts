import { randomUUID } from 'node:crypto';
import axios, {
  AxiosError,
  AxiosHeaderValue,
  AxiosInstance,
  AxiosRequestConfig,
  AxiosResponse,
  InternalAxiosRequestConfig,
  RawAxiosRequestHeaders,
} from 'axios';
import * as rax from 'retry-axios';
import { RetryConfig } from 'retry-axios';
import md5 from 'md5';
import { safeJwtCanonicalIdParse, safeJsonParse, serializeAxiosError } from '../util';
import { InternalException } from '../exceptions/internalException';
import { ClientException } from '../exceptions/clientException';
import { orionCorrelationIdRoot } from '../shared';
import { CacheOptions, setupCache } from 'axios-cache-interceptor';

const invalidToken: string = 'Invalid token';

const compressedResponseEncodings: string = 'gzip, compress, deflate, br';

const uncompressedResponseEncoding: string = 'identity';

/**
 * Allows to specify which http data should be logged.
 */
export enum HttpLogType {
  requests = 'requests',
  responses = 'responses',
}

export default class HttpClient {
  private readonly logFunction: (...msg: any) => void;

  private readonly logOptions: HttpLogOptions;

  private readonly tokenResolverFunction?: () => Promise<string>;

  private readonly correlationIdResolverFunction?: () => string;

  private readonly client: AxiosInstance;

  private readonly enableRetry: boolean;

  private readonly enableCache: boolean;

  private readonly timeout?: number;

  private readonly clientExceptionStatusCodeMapOverride?: Record<number, number>;

  private readonly whitelistedDomains?: string[];

  private readonly requestCompressedResponses: boolean;

  /**
   * Create a new Instance of the HttpClient
   */
  // eslint-disable-next-line complexity
  constructor(options?: HttpClientOptions) {
    // eslint-disable-next-line no-console
    this.logFunction = options?.logFunction ?? console.log;
    this.logOptions = options?.logOptions ?? { enabledLogs: [HttpLogType.requests] };
    this.tokenResolverFunction = options?.tokenResolver;
    this.correlationIdResolverFunction = options?.correlationIdResolver;
    this.enableCache = options?.enableCache ?? false;
    this.enableRetry = options?.enableRetry ?? false;
    this.timeout = options?.timeout;
    this.clientExceptionStatusCodeMapOverride = options?.clientExceptionStatusCodeMapOverride;
    this.client = options?.client ?? axios.create();
    this.whitelistedDomains = options?.whitelistedDomains;
    this.requestCompressedResponses = options?.requestCompressedResponses ?? true;

    if (this.enableCache) {
      setupCache(this.client, {
        // 5 minutes TTL
        ttl: 5 * 60 * 1000,
        // Respect cache-control headers and have ttl as a fallback https://axios-cache-interceptor.js.org/config/request-specifics#cache-interpretheader
        interpretHeader: true,
        // Serve stale cache on error
        staleIfError: true,
        // Use custom cache key to include auth, url, params and body hash
        generateKey: (req) => HttpClient.generateCacheKey(req),
        // Allow overriding defaults via provided options
        ...options?.cacheOptions,
      });
    }

    if (this.enableRetry) {
      this.client.defaults.raxConfig = {
        ...options?.retryOptions,
        httpMethodsToRetry: ['GET', 'HEAD', 'OPTIONS', 'DELETE', 'PUT', 'POST'], // extending the defaults to retry POST calls
        onRetryAttempt: async (err) => {
          this.logFunction({
            title: 'HTTP Response Error Retry',
            level: 'INFO',
            retryAttempt: err.config?.raxConfig?.currentRetryAttempt,
            ...HttpClient.extractRequestLogData(err.config),
            error: serializeAxiosError(err),
          });
        },
      };
      // attach retry-axios
      rax.attach(this.client);
    }

    if (this.timeout) {
      this.client.defaults.timeout = this.timeout;
    }

    this.client.interceptors.request.use(
      (config) => {
        this.setAcceptEncodingIfNotSpecified(config);

        if (this.logOptions.enabledLogs.includes(HttpLogType.requests)) {
          this.logFunction({
            title: 'HTTP Request',
            level: 'INFO',
            ...HttpClient.extractRequestLogData(config),
          });
        }

        if (!config.url) {
          throw new InternalException('HttpClient Error: "url" must be defined');
        }
        this.stripAuthHeaderIfNotWhitelisted(config);
        return config;
      },
      (error: AxiosError) => {
        const serializedAxiosError = serializeAxiosError(error);
        this.logFunction({
          title: 'HTTP Request Error',
          level: 'WARN',
          ...HttpClient.extractRequestLogData(error.config),
          error: serializedAxiosError,
        });

        const hostname = error.config?.url
          ? new URL(error.config.url, error.config.baseURL).hostname
          : 'N/A';
        throw new ClientException(
          hostname,
          serializedAxiosError?.status,
          serializedAxiosError?.details,
          serializedAxiosError?.message,
          this.clientExceptionStatusCodeMapOverride,
        );
      },
    );

    this.client.interceptors.response.use(
      (response) => {
        if (this.logOptions.enabledLogs.includes(HttpLogType.responses)) {
          this.logFunction({
            title: 'HTTP Response',
            level: 'INFO',
            ...HttpClient.extractRequestLogData(response.config),
            response: response.data,
          });
        }

        return response;
      },
      // eslint-disable-next-line complexity
      (error: AxiosError | ClientException) => {
        // when retries are configured, this middleware gets triggered for each retry
        // it changes the error object to ClientException and therefore the transformation can be run only once
        if (error instanceof ClientException) {
          throw error;
        }

        const serializedAxiosError = serializeAxiosError(error);
        if (error.message === invalidToken) {
          this.logFunction({
            title: 'HTTP call skipped due to a token error',
            level: 'INFO',
            ...HttpClient.extractRequestLogData(error.config),
            error: serializedAxiosError,
          });
        } else {
          this.logFunction({
            title: 'HTTP Response Error',
            level: 'INFO',
            ...HttpClient.extractRequestLogData(error.config),
            error: serializedAxiosError,
          });
        }

        const hostname = error.config?.url
          ? new URL(error.config.url, error.config.baseURL).hostname
          : 'N/A';
        throw new ClientException(
          hostname,
          serializedAxiosError?.status,
          serializedAxiosError?.details,
          serializedAxiosError?.message,
          this.clientExceptionStatusCodeMapOverride,
        );
      },
    );
  }

  private static extractRequestLogData(requestConfig?: AxiosRequestConfig): object {
    if (!requestConfig) {
      return {};
    }

    return {
      method: requestConfig.method,
      url: requestConfig.url,
      query: requestConfig.params,
      request: safeJsonParse(requestConfig.data, requestConfig.data),
      correlationId: requestConfig.headers?.[orionCorrelationIdRoot],
    };
  }

  // implemented based on https://github.com/RasCarlito/axios-cache-adapter/blob/master/src/cache.js#L77
  // eslint-disable-next-line complexity
  public static generateCacheKey(req: AxiosRequestConfig): string {
    const prefix: string = req.headers?.Authorization
      ? (safeJwtCanonicalIdParse(req.headers.Authorization.replace('Bearer ', '')) ?? randomUUID())
      : 'shared';
    const url = `${req.baseURL ? req.baseURL : ''}${req.url}`;
    const query = req.params ? JSON.stringify(req.params) : ''; // possible improvement: optimize cache-hit ratio by sorting the query params
    const key = `${prefix}/${url}${query}`;
    return `${key}${req.data ? md5(req.data) : ''}`;
  }

  /**
   * Checks whether the given url's hostname exactly matches or is a subdomain of, one of the whitelistedDomains.
   * If no whitelistedDomains were provided, all urls are considered whitelisted.
   */
  private isUrlWhitelisted(url: string, config?: AxiosRequestConfig): boolean {
    if (!this.whitelistedDomains) {
      return true;
    }

    let hostname: string;
    try {
      const resolvedUrl = config ? this.client.getUri({ ...config, url, params: null }) : url;
      hostname = new URL(resolvedUrl).hostname.toLowerCase();
    } catch {
      return false;
    }

    return this.whitelistedDomains.some((domain) => {
      const normalizedDomain = domain.toLowerCase();

      return (
        normalizedDomain.length > 0 &&
        (hostname === normalizedDomain || hostname.endsWith(`.${normalizedDomain}`))
      );
    });
  }

  /**
   * Resolves the token with the token provider and adds it to the headers
   */
  async createHeadersWithResolvedToken(
    headers?: RawAxiosRequestHeaders | { [key: string]: AxiosHeaderValue } | Record<string, string>,
  ): Promise<{ [p: string]: AxiosHeaderValue }> {
    const newHeaders: { [key: string]: AxiosHeaderValue } = {};
    if (this.correlationIdResolverFunction) {
      newHeaders[orionCorrelationIdRoot] = this.correlationIdResolverFunction();
    }

    if (this.tokenResolverFunction) {
      if (
        headers &&
        Object.entries(headers).some(
          ([header, value]) => header.toLowerCase() === 'authorization' && value,
        )
      ) {
        throw new InternalException(
          'Authorization header already specified, please create a new HttpClient with a different (or without a) tokenResolver',
        );
      } else {
        const token = await this.tokenResolverFunction();
        newHeaders.Authorization = `Bearer ${token}`;
      }
    }

    return {
      ...(headers as { [key: string]: AxiosHeaderValue }),
      ...newHeaders,
    };
  }

  private setAcceptEncodingIfNotSpecified(config: InternalAxiosRequestConfig): void {
    config.headers.set(
      'Accept-Encoding',
      this.requestCompressedResponses ? compressedResponseEncodings : uncompressedResponseEncoding,
      false,
    );
  }

  /**
   * Removes the Authorization header when the url is not whitelisted (only applies if whitelistedDomains was configured)
   */
  private stripAuthHeaderIfNotWhitelisted(config: InternalAxiosRequestConfig): void {
    if (!this.whitelistedDomains) {
      return;
    }

    if (!this.isUrlWhitelisted(config.url ?? '', config)) {
      config.headers.delete('Authorization');
    }

    const beforeRedirect = config.beforeRedirect;
    config.beforeRedirect = (options, responseDetails, requestDetails) => {
      beforeRedirect?.(options, responseDetails, requestDetails);

      if (!this.isUrlWhitelisted(options.href)) {
        Object.keys(options.headers ?? {}).forEach((header) => {
          if (header.toLowerCase() === 'authorization') {
            delete options.headers[header];
          }
        });
      }
    };
  }

  /**
   * Get from the given url. Bearer token is automatically injected if tokenResolverFunction was provided to the constructor.
   */
  async get<T = any>(
    url: string,
    config: AxiosRequestConfig = { responseType: 'json' },
  ): Promise<AxiosResponse<T>> {
    const headers = await this.createHeadersWithResolvedToken(config.headers);
    return this.client.get<T>(url, {
      responseType: 'json',
      ...config,
      headers,
    });
  }

  /**
   * Post data to the given url. Bearer token is automatically injected if tokenResolverFunction was provided to the constructor.
   */
  async post<T = any>(
    url: string,
    data: any,
    config: AxiosRequestConfig = {},
  ): Promise<AxiosResponse<T>> {
    const headers = await this.createHeadersWithResolvedToken(config.headers);
    return this.client.post<T>(url, data, { ...config, headers });
  }

  /**
   * Put data to the given url. Bearer token is automatically injected if tokenResolverFunction was provided to the constructor.
   */
  async put<T = any>(
    url: string,
    data: any,
    config: AxiosRequestConfig = {},
  ): Promise<AxiosResponse<T>> {
    const headers = await this.createHeadersWithResolvedToken(config.headers);
    return this.client.put<T>(url, data, { ...config, headers });
  }

  /**
   * Patch data on the given url. Bearer token is automatically injected if tokenResolverFunction was provided to the constructor.
   */
  async patch<T = any>(
    url: string,
    data: any,
    config: AxiosRequestConfig = {},
  ): Promise<AxiosResponse<T>> {
    const headers = await this.createHeadersWithResolvedToken(config.headers);
    return this.client.patch<T>(url, data, { ...config, headers });
  }

  /**
   * Delete the resource on the given url. Bearer token is automatically injected if tokenResolverFunction was provided to the constructor.
   */
  async delete<T = any>(url: string, config: AxiosRequestConfig = {}): Promise<AxiosResponse<T>> {
    const headers = await this.createHeadersWithResolvedToken(config.headers);
    return this.client.delete<T>(url, { ...config, headers });
  }

  /**
   * Makes a head call to the provided url. Bearer token is automatically injected if tokenResolverFunction was provided to the constructor.
   */
  async head<T = any>(url: string, config: AxiosRequestConfig = {}): Promise<AxiosResponse<T>> {
    const headers = await this.createHeadersWithResolvedToken(config.headers);
    return this.client.head<T>(url, { ...config, headers });
  }

  /**
   * Makes an options call to the provided url. Bearer token is automatically injected if tokenResolverFunction was provided to the constructor.
   */
  async options<T = any>(url: string, config: AxiosRequestConfig = {}): Promise<AxiosResponse<T>> {
    const headers = await this.createHeadersWithResolvedToken(config.headers);
    return this.client.options<T>(url, { ...config, headers });
  }
}

export interface HttpClientOptions {
  /**
   * An Axios Instance (disables caching and retrying)
   */
  client?: AxiosInstance;
  /**
   * A function that returns a bearer token
   */
  tokenResolver?: () => Promise<string>;
  /**
   * Logger function
   */
  logFunction?: (...msg) => void;
  /**
   * Logger options
   */
  logOptions?: HttpLogOptions;
  /**
   * A function that returns a correlation ID
   */
  correlationIdResolver?: () => string;
  /**
   * enable caching (false by default)
   */
  enableCache?: boolean;
  /**
   * Cache options (global defaults for axios-cache-interceptor)
   * @link https://axios-cache-interceptor.js.org/config
   */
  cacheOptions?: CacheOptions;
  /**
   * Enable automatic retries
   */
  enableRetry?: boolean;
  /**
   * Retry options
   * @link https://github.com/JustinBeckwith/retry-axios/blob/v2.6.0/src/index.ts#L11
   */
  retryOptions?: RetryConfig;
  /**
   * Number of milliseconds before the request times out. Default or `0` is no time out.
   * @link https://github.com/axios/axios/blob/main/README.md#request-config
   */
  timeout?: number;
  /**
   * Override the default mapping of status code when wrapping error responses returned by dependencies into ClientException.
   * This is useful, when dependent services return incorrect status codes than then drive incorrect behavior upstream (e.g. 403 instead of 503)
   */
  clientExceptionStatusCodeMapOverride?: Record<number, number>;
  /**
   * If provided forwards JWT token only to whitelisted domains
   */
  whitelistedDomains?: string[];
  /**
   * Ask servers for compressed responses by sending `Accept-Encoding: gzip, compress, deflate, br` (true by default).
   * Compressed responses are decompressed transparently. Set to `false` to send `Accept-Encoding: identity` and
   * request uncompressed responses. An `Accept-Encoding` header specified on the request always takes precedence.
   * Requesting compressed responses reduces the transferred data and therefore the NAT gateway costs.
   */
  requestCompressedResponses?: boolean;
}

/**
 * Log options object.
 */
export interface HttpLogOptions {
  enabledLogs: HttpLogType[];
}
