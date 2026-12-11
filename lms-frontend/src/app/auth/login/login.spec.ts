import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { Component, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter, Router, RouterLink } from '@angular/router';
import { ToastrService } from 'ngx-toastr';
import { environment } from '../../../environment/env';
import { Login } from './login';

@Component({ standalone: true, template: '' })
class DummyComponent {}

describe('Login', () => {
  let component: Login;
  let fixture: ComponentFixture<Login>;
  let httpMock: HttpTestingController;
  let router: Router;
  let toastrSpy: jasmine.SpyObj<ToastrService>;

  beforeEach(async () => {
    localStorage.clear();
    toastrSpy = jasmine.createSpyObj<ToastrService>('ToastrService', [
      'success',
      'error',
    ]);

    await TestBed.configureTestingModule({
      imports: [Login],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([
          { path: 'auth/login', component: Login },
          { path: 'auth/register', component: DummyComponent },
        ]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: ToastrService, useValue: toastrSpy },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(Login);
    component = fixture.componentInstance;
    httpMock = TestBed.inject(HttpTestingController);
    router = TestBed.inject(Router);
    fixture.detectChanges();
  });

  afterEach(() => {
    httpMock.verify();
    localStorage.clear();
  });

  it('should create and expose Create an account link to /auth/register', () => {
    expect(component).toBeTruthy();
    const link = fixture.debugElement.query(By.directive(RouterLink));
    expect(link).toBeTruthy();
    expect(link.attributes['routerLink']).toBe('/auth/register');
    expect(fixture.nativeElement.textContent).toContain('Create an account');
  });

  it('preserves existing login API call and navigates to / on success', () => {
    const navSpy = spyOn(router, 'navigate').and.resolveTo(true);
    component.loginForm.setValue({
      email: 'user@example.com',
      password: 'Password123',
      rememberMe: false,
    });
    component.inputType = 'email';

    component.loginWithApi();

    const loginReq = httpMock.expectOne(`${environment.AUTH_BASE_URL}/login`);
    expect(loginReq.request.method).toBe('POST');
    loginReq.flush({
      success: true,
      data: {
        access_token: 'jwt-1',
        refresh_token: 'ref-1',
        user: { id: 'u1', email: 'user@example.com' },
        organization: { id: 'org1', name: 'Org 1' },
        membership: { role: 'owner' },
      },
    });

    const permReq = httpMock.expectOne(`${environment.AUTH_BASE_URL}/permissions`);
    permReq.flush({
      success: true,
      data: { roles: [{ code: 'organization_admin' }], permission_codes: ['LMS_VIEW'] },
    });

    expect(toastrSpy.success).toHaveBeenCalled();
    expect(navSpy).toHaveBeenCalledWith(['/']);
  });
});
