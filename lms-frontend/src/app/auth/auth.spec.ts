import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { environment } from '../../environment/env';
import { STORAGEENUMS } from '../shared/enum';
import { Auth } from './auth';

describe('Auth', () => {
  let service: Auth;
  let httpMock: HttpTestingController;

  beforeEach(() => {
    localStorage.clear();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
      ],
    });
    service = TestBed.inject(Auth);
    httpMock = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    httpMock.verify();
    localStorage.clear();
  });

  it('should be created', () => {
    expect(service).toBeTruthy();
  });

  it('calls POST /auth/register with the typed payload', () => {
    const payload = {
      first_name: 'Asha',
      last_name: 'Patel',
      email: 'asha@example.com',
      password: 'Password123',
      confirm_password: 'Password123',
      organization_name: 'Asha Academy',
    };

    let responseSuccess = false;
    service.register(payload).subscribe((res) => {
      responseSuccess = res.success;
    });

    const req = httpMock.expectOne(`${environment.AUTH_BASE_URL}/register`);
    expect(req.request.method).toBe('POST');
    expect(req.request.body).toEqual(payload);
    req.flush({ success: true, message: 'User registered successfully', data: {} });
    expect(responseSuccess).toBeTrue();
  });

  it('calls POST /auth/login and clears storage on logout', () => {
    service.login({ email: 'u@example.com', password: 'Password123' }).subscribe();
    const req = httpMock.expectOne(`${environment.AUTH_BASE_URL}/login`);
    expect(req.request.method).toBe('POST');
    req.flush({ success: true, data: {} });

    localStorage.setItem(STORAGEENUMS.AUTH_TOKEN, 'token');
    service.logout();
    expect(localStorage.getItem(STORAGEENUMS.AUTH_TOKEN)).toBeNull();
  });
});
