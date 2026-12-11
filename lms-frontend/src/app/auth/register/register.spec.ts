import { provideHttpClient, withInterceptors, HttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { Component, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter, Router, RouterLink, UrlTree } from '@angular/router';
import { ToastrService } from 'ngx-toastr';
import { of, throwError } from 'rxjs';
import { environment } from '../../../environment/env';
import { RoleRedirectGuard } from '../../core/guards/role-redirect.guard';
import { AuthSessionService } from '../../core/session/auth-session.service';
import { PermissionStore } from '../../services/permission.service';
import { StorageService } from '../../services/storage-service';
import { tokenInterceptor } from '../../services/token.interceptor';
import { STORAGEENUMS } from '../../shared/enum';
import { Auth } from '../auth';
import { Register } from './register';

@Component({ standalone: true, template: '' })
class DummyRouteComponent {}

function fillValidForm(component: Register) {
  component.registerForm.setValue({
    first_name: ' Asha ',
    last_name: ' Patel ',
    organization_name: ' Asha Academy ',
    email: '  Asha@Example.com  ',
    password: 'Password123',
    confirm_password: 'Password123',
    registration_code: '',
  });
}

describe('Register Component & Auth Integration', () => {
  let fixture: ComponentFixture<Register>;
  let component: Register;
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
      imports: [Register],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([
          { path: 'auth/login', component: DummyRouteComponent },
          { path: 'auth/register', component: Register },
          { path: 'register', redirectTo: '/auth/register' },
          { path: 'admin/dashboard', component: DummyRouteComponent },
        ]),
        provideHttpClient(withInterceptors([tokenInterceptor])),
        provideHttpClientTesting(),
        { provide: ToastrService, useValue: toastrSpy },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(Register);
    component = fixture.componentInstance;
    httpMock = TestBed.inject(HttpTestingController);
    router = TestBed.inject(Router);
    fixture.detectChanges();
  });

  afterEach(() => {
    httpMock.verify();
    localStorage.clear();
  });

  it('renders the registration page and a navigation link back to /auth/login', () => {
    expect(component).toBeTruthy();
    const loginLink = fixture.debugElement.query(By.directive(RouterLink));
    expect(loginLink).toBeTruthy();
    expect(loginLink.attributes['routerLink']).toBe('/auth/login');
  });

  it('validates all required fields, email format, weak passwords, >72 byte passwords, and mismatch', () => {
    expect(component.registerForm.valid).toBeFalse();

    // Whitespace-only fields fail
    component.registerForm.patchValue({
      first_name: '   ',
      last_name: '   ',
      organization_name: '   ',
      email: 'invalid-email',
      password: 'short',
      confirm_password: 'short',
    });
    expect(component.registerForm.get('first_name')?.hasError('required')).toBeTrue();
    expect(component.registerForm.get('last_name')?.hasError('required')).toBeTrue();
    expect(component.registerForm.get('organization_name')?.hasError('required')).toBeTrue();
    expect(component.registerForm.get('email')?.hasError('invalidEmail')).toBeTrue();
    expect(component.registerForm.get('password')?.hasError('minlength')).toBeTrue();
    expect(component.registerForm.get('password')?.hasError('passwordComplexity')).toBeTrue();

    // >72 UTF-8 bytes rejected
    component.registerForm.patchValue({
      password: 'A1' + 'b'.repeat(71),
      confirm_password: 'A1' + 'b'.repeat(71),
    });
    expect(component.registerForm.get('password')?.hasError('maxBytes')).toBeTrue();

    // Mismatch rejected
    component.registerForm.patchValue({
      password: 'Password123',
      confirm_password: 'Password456',
    });
    expect(component.registerForm.hasError('passwordMismatch')).toBeTrue();

    // Invalid form does not trigger HTTP call
    component.submit();
    httpMock.expectNone(`${environment.AUTH_BASE_URL}/register`);
  });

  it('normalizes email, strips extra fields, skips stale Bearer JWT, prevents duplicate submit, persists session, hydrates permissions, and navigates to /', () => {
    localStorage.setItem(STORAGEENUMS.AUTH_TOKEN, 'stale-old-jwt');
    const navigateSpy = spyOn(router, 'navigate').and.resolveTo(true);

    fillValidForm(component);
    component.submit();
    expect(component.isLoading()).toBeTrue();

    // Duplicate click while in flight is ignored
    component.submit();

    const regReq = httpMock.expectOne(`${environment.AUTH_BASE_URL}/register`);
    expect(regReq.request.method).toBe('POST');
    expect(regReq.request.headers.has('Authorization')).toBeFalse();
    expect(regReq.request.body).toEqual({
      first_name: 'Asha',
      last_name: 'Patel',
      email: 'asha@example.com',
      password: 'Password123',
      confirm_password: 'Password123',
      organization_name: 'Asha Academy',
    });

    regReq.flush({
      success: true,
      message: 'User registered successfully',
      data: {
        access_token: 'new-jwt-token',
        refresh_token: 'new-refresh-token',
        token_type: 'Bearer',
        user: {
          id: 'user-1',
          first_name: 'Asha',
          last_name: 'Patel',
          email: 'asha@example.com',
          is_active: true,
        },
        organization: {
          id: 'org-1',
          name: 'Asha Academy',
          slug: 'asha-academy',
          is_active: true,
        },
        membership: { role: 'owner', role_ids: ['role-1'] },
      },
    });

    // Hydration request carries the newly persisted Authorization Bearer token
    const permReq = httpMock.expectOne(`${environment.AUTH_BASE_URL}/permissions`);
    expect(permReq.request.method).toBe('GET');
    expect(permReq.request.headers.get('Authorization')).toBe('Bearer new-jwt-token');
    permReq.flush({
      success: true,
      data: {
        roles: [{ id: 'role-1', code: 'organization_admin', name: 'Organization Admin' }],
        permission_codes: ['ORG_ADMIN', 'MEMBER_CREATE'],
      },
    });

    const storage = TestBed.inject(StorageService);
    const permStore = TestBed.inject(PermissionStore);

    expect(storage.getItem(STORAGEENUMS.AUTH_TOKEN)).toBe('new-jwt-token');
    expect(storage.getItem(STORAGEENUMS.ORGANIZATION_ID)).toBe('org-1');
    expect(storage.getItem(STORAGEENUMS.ROLE)).toBe('organization_admin');
    expect(permStore.hasPermission('ORG_ADMIN')).toBeTrue();
    expect(toastrSpy.success).toHaveBeenCalled();
    expect(navigateSpy).toHaveBeenCalledWith(['/']);
    expect(component.isLoading()).toBeFalse();
  });

  it('clears persisted session if permission hydration fails after HTTP 201', () => {
    fillValidForm(component);
    component.submit();

    const regReq = httpMock.expectOne(`${environment.AUTH_BASE_URL}/register`);
    regReq.flush({
      success: true,
      message: 'User registered successfully',
      data: {
        access_token: 'new-jwt-token',
        refresh_token: 'new-refresh-token',
        user: { id: 'user-1', first_name: 'Asha', last_name: 'Patel', email: 'asha@example.com', is_active: true },
        organization: { id: 'org-1', name: 'Asha Academy', slug: 'asha-academy', is_active: true },
        membership: { role: 'owner' },
      },
    });

    const permReq = httpMock.expectOne(`${environment.AUTH_BASE_URL}/permissions`);
    permReq.flush(
      { success: false, message: 'Permissions unavailable' },
      { status: 500, statusText: 'Server Error' },
    );

    expect(localStorage.getItem(STORAGEENUMS.AUTH_TOKEN)).toBeNull();
    expect(localStorage.getItem(STORAGEENUMS.USER_ID)).toBeNull();
    expect(component.registerError()).toContain('could not load your workspace permissions');
  });

  it('maps HTTP 400, 403 (closed), 403 (invite code), 409, 429, and 500 errors safely', () => {
    // 400
    fillValidForm(component);
    component.submit();
    httpMock
      .expectOne(`${environment.AUTH_BASE_URL}/register`)
      .flush({ success: false, message: 'Password must include a number' }, { status: 400, statusText: 'Bad Request' });
    expect(component.registerError()).toBe('Password must include a number');

    // 403 closed
    component.submit();
    httpMock
      .expectOne(`${environment.AUTH_BASE_URL}/register`)
      .flush({ success: false, message: 'Public registration is closed after initial setup' }, { status: 403, statusText: 'Forbidden' });
    expect(component.registerError()).toContain('currently closed');
    expect(component.inviteCodeRequired()).toBeFalse();

    // 403 invite code -> reveals field & sends code without storing in localStorage
    component.submit();
    httpMock
      .expectOne(`${environment.AUTH_BASE_URL}/register`)
      .flush({ success: false, message: 'Invalid or missing registration invite code' }, { status: 403, statusText: 'Forbidden' });
    expect(component.inviteCodeRequired()).toBeTrue();
    expect(component.registerError()).toContain('invite code');

    component.registerForm.patchValue({ registration_code: 'INVITE-2026' });
    component.submit();
    const retryReq = httpMock.expectOne(`${environment.AUTH_BASE_URL}/register`);
    expect(retryReq.request.body.registration_code).toBe('INVITE-2026');
    retryReq.flush({ success: false, message: 'User with this email already exists' }, { status: 409, statusText: 'Conflict' });
    expect(component.registerError()).toContain('already registered');
    expect(JSON.stringify(localStorage)).not.toContain('INVITE-2026');

    // 429
    component.submit();
    httpMock
      .expectOne(`${environment.AUTH_BASE_URL}/register`)
      .flush(
        { success: false, message: 'Too many registration attempts' },
        { status: 429, statusText: 'Too Many Requests', headers: { 'Retry-After': '60' } },
      );
    expect(component.registerError()).toContain('60 seconds');

    // 500 hides SQL/stack details
    component.submit();
    httpMock
      .expectOne(`${environment.AUTH_BASE_URL}/register`)
      .flush(
        { success: false, message: 'SQL syntax error at table users' },
        { status: 500, statusText: 'Internal Server Error' },
      );
    expect(component.registerError()).toBe(
      'Something went wrong while creating your account. Please try again later.',
    );
  });

  it('preserves tokenInterceptor Bearer behavior on protected endpoints', () => {
    localStorage.setItem(STORAGEENUMS.AUTH_TOKEN, 'active-token');
    const http = TestBed.inject(HttpClient);

    http.get(`${environment.LMS_BASE_URL}/users/me`).subscribe();
    const protectedReq = httpMock.expectOne(`${environment.LMS_BASE_URL}/users/me`);
    expect(protectedReq.request.headers.get('Authorization')).toBe('Bearer active-token');
    protectedReq.flush({ success: true, data: {} });
  });

  it('RoleRedirectGuard routes organization_admin, super_admin, teacher, and student to their dashboards', () => {
    const storage = TestBed.inject(StorageService);
    const session = TestBed.inject(AuthSessionService);
    spyOn(session, 'restoreSession').and.returnValue(of(true));

    const expectations: Array<[string, string]> = [
      ['organization_admin', '/admin/dashboard'],
      ['super_admin', '/platform/dashboard'],
      ['teacher', '/teacher/dashboard'],
      ['student', '/student/dashboard'],
    ];

    for (const [role, expectedUrl] of expectations) {
      storage.setItem(STORAGEENUMS.ROLE, role);
      session.loadFromStorage();

      let resultUrl = '';
      TestBed.runInInjectionContext(() => {
        const obs = RoleRedirectGuard({} as any, {} as any);
        (obs as any).subscribe((tree: UrlTree) => {
          resultUrl = router.serializeUrl(tree);
        });
      });

      expect(resultUrl).toBe(expectedUrl);
    }
  });
});
