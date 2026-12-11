import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, catchError, map, of, switchMap, tap, throwError } from 'rxjs';
import { environment } from '../../environment/env';
import { STORAGEENUMS } from '../shared/enum';
import { StorageService } from '../services/storage-service';
import { PermissionStore } from '../services/permission.service';

export interface AuthUser {
  id: string;
  first_name: string;
  last_name: string;
  email: string;
  is_active: boolean;
  created_at?: string;
  updated_at?: string;
}

export interface AuthOrganization {
  id: string;
  name: string;
  slug: string;
  is_active: boolean;
}

export interface AuthMembership {
  role: string;
  role_ids?: string[];
}

export interface AuthSessionData {
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  user?: AuthUser;
  organization?: AuthOrganization;
  membership?: AuthMembership;
  permissions_version?: string;
}

export interface RegisterPayload {
  first_name: string;
  last_name: string;
  email: string;
  password: string;
  confirm_password: string;
  organization_name: string;
  registration_code?: string;
}

export interface RegisterResponse {
  success: boolean;
  message: string;
  data: AuthSessionData;
}

export interface LoginPayload {
  email: string;
  password: string;
}

@Injectable({
  providedIn: 'root',
})
export class Auth {
  private http = inject(HttpClient);
  private str = inject(StorageService);
  private permissionStore = inject(PermissionStore);
  private registerUrl = `${environment.AUTH_BASE_URL}/register`;
  private loginUrl = `${environment.AUTH_BASE_URL}/login`;
  private meUrl = `${environment.AUTH_BASE_URL}/me`;
  private permissionsUrl = `${environment.AUTH_BASE_URL}/permissions`;

  register(payload: RegisterPayload): Observable<RegisterResponse> {
    return this.http.post<RegisterResponse>(this.registerUrl, payload);
  }

  login(payload: LoginPayload): Observable<any> {
    return this.http.post(this.loginUrl, payload);
  }

  restoreSession(): Observable<boolean> {
    const token = this.str?.getItem(STORAGEENUMS.AUTH_TOKEN);
    if (!token) {
      return of(false);
    }

    console.log('[Auth] restoring session with /auth/me');
    return this.http.get(this.meUrl).pipe(
      tap((response: any) => {
        this.persistSession(response?.data);
        console.log('[Auth] token restore success');
      }),
      switchMap(() => this.hydratePermissions()),
      map(() => true),
      catchError((error) => {
        console.warn('[Auth] token restore failed', error);
        this.logout();
        return of(false);
      }),
    );
  }

  persistSession(data?: AuthSessionData | null): void {
    if (!data) return;

    const user = data.user;
    const organization = data.organization;
    const role = data.membership?.role;

    if (data.access_token) {
      this.str.setItem(STORAGEENUMS.AUTH_TOKEN, data.access_token);
    }
    if (data.refresh_token) {
      this.str.setItem(STORAGEENUMS.REFRESH_TOKEN, data.refresh_token);
    }
    if (user?.id) {
      this.str.setItem(STORAGEENUMS.USER_ID, user.id);
    }
    if (user) {
      this.str.setItem(STORAGEENUMS.USER, user);
    }
    if (organization?.id) {
      this.str.setItem(STORAGEENUMS.ORGANIZATION_ID, organization.id);
      this.str.setItem(STORAGEENUMS.CLIENT, organization);
    }
    if (role) {
      this.str.setItem(STORAGEENUMS.ROLE, role);
    }
    this.str.setItem(STORAGEENUMS.IS_AUTHENTICATED, 'true');
  }

  hydratePermissions(throwOnError = false): Observable<string[]> {
    return this.http.get(this.permissionsUrl).pipe(
      map((response: any) => {
        const codes = response?.data?.permission_codes || [];
        const roleCode = this.pickWorkspaceRole(response?.data?.roles || []);
        if (roleCode) {
          this.str.setItem(STORAGEENUMS.ROLE, roleCode);
        }
        this.permissionStore?.setPermissions(codes);
        console.log('[Auth] permissions hydrated', codes);
        return codes;
      }),
      catchError((error) => {
        console.warn('[Auth] permissions hydration failed', error);
        this.permissionStore?.setPermissions([]);
        if (throwOnError) {
          return throwError(() => error);
        }
        return of([]);
      }),
    );
  }

  private pickWorkspaceRole(roles: any[]): string {
    const codes = roles.map((role) => role?.code).filter(Boolean);
    const priority = [
      'super_admin',
      'organization_admin',
      'teacher',
      'student',
      'reviewer',
    ];
    return priority.find((role) => codes.includes(role)) || codes[0] || '';
  }

  logout(): void {
    console.log('[Auth] logout and clear local session');
    this.str?.clear();
    this.permissionStore?.clear();
  }
}
