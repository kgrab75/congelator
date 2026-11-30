import { Injectable } from '@nestjs/common';

@Injectable()
export class AppService {
  getService() {
    return { service: 'congelator' };
  }
}
