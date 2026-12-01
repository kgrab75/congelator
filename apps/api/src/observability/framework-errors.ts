import { STATUS_CODES } from 'node:http';
import { Catch, HttpException } from '@nestjs/common';
import type { ArgumentsHost } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import type { Request, Response } from 'express';

@Catch(HttpException)
export class FrameworkErrorFilter extends BaseExceptionFilter<HttpException> {
  override catch(exception: HttpException, host: ArgumentsHost) {
    const http = host.switchToHttp();
    if (http.getRequest<Request>().route) {
      super.catch(exception, host);
      return;
    }
    // Router and parser errors can quote the original URL or body before a route is matched.
    const response = http.getResponse<Response>();
    if (response.headersSent) {
      response.end();
      return;
    }
    const statusCode = exception.getStatus();
    response.status(statusCode).json({ statusCode, message: STATUS_CODES[statusCode] ?? 'Request failed' });
  }
}
