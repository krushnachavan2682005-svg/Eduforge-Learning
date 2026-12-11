import { CommonModule } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Component, OnInit, inject, signal } from '@angular/core';
import {
  AbstractControl,
  FormBuilder,
  FormGroup,
  ReactiveFormsModule,
  ValidationErrors,
  ValidatorFn,
  Validators,
} from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { ToastrService } from 'ngx-toastr';
import { finalize, switchMap, tap, throwError } from 'rxjs';
import { Auth, RegisterPayload } from '../auth';
import { StorageService } from '../../services/storage-service';
import { STORAGEENUMS } from '../../shared/enum';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function trimmedRequiredValidator(
  control: AbstractControl,
): ValidationErrors | null {
  const value = String(control.value ?? '').trim();
  return value.length > 0 ? null : { required: true };
}

function trimmedMaxLengthValidator(max: number): ValidatorFn {
  return (control: AbstractControl): ValidationErrors | null => {
    const value = String(control.value ?? '').trim();
    if (!value) return null;
    return value.length <= max
      ? null
      : { maxlength: { requiredLength: max, actualLength: value.length } };
  };
}

function emailFormatValidator(
  control: AbstractControl,
): ValidationErrors | null {
  const value = String(control.value ?? '').trim();
  if (!value) return null;
  return EMAIL_PATTERN.test(value) ? null : { invalidEmail: true };
}

function passwordComplexityValidator(
  control: AbstractControl,
): ValidationErrors | null {
  const value = String(control.value ?? '');
  if (!value) return null;

  const errors: ValidationErrors = {};
  if (value.length < 8) {
    errors['minlength'] = { requiredLength: 8, actualLength: value.length };
  }
  if (!/[A-Za-z]/.test(value) || !/[0-9]/.test(value)) {
    errors['passwordComplexity'] = true;
  }
  if (new TextEncoder().encode(value).length > 72) {
    errors['maxBytes'] = true;
  }
  return Object.keys(errors).length ? errors : null;
}

function passwordMatchValidator(
  group: AbstractControl,
): ValidationErrors | null {
  const password = group.get('password')?.value ?? '';
  const confirm = group.get('confirm_password')?.value ?? '';
  if (!confirm) return null;
  return password === confirm ? null : { passwordMismatch: true };
}

@Component({
  selector: 'app-register',
  standalone: true,
  imports: [CommonModule, ReactiveFormsModule, RouterLink],
  templateUrl: './register.html',
  styleUrl: './register.scss',
})
export class Register implements OnInit {
  private fb = inject(FormBuilder);
  private authService = inject(Auth);
  private router = inject(Router);
  private route = inject(ActivatedRoute);
  private str = inject(StorageService);
  private toastr = inject(ToastrService);

  registerForm: FormGroup = this.fb.group(
    {
      first_name: [
        '',
        [trimmedRequiredValidator, trimmedMaxLengthValidator(100)],
      ],
      last_name: [
        '',
        [trimmedRequiredValidator, trimmedMaxLengthValidator(100)],
      ],
      organization_name: [
        '',
        [trimmedRequiredValidator, trimmedMaxLengthValidator(150)],
      ],
      email: [
        '',
        [
          trimmedRequiredValidator,
          trimmedMaxLengthValidator(255),
          emailFormatValidator,
        ],
      ],
      password: ['', [Validators.required, passwordComplexityValidator]],
      confirm_password: ['', [Validators.required]],
      registration_code: [''],
    },
    { validators: passwordMatchValidator },
  );

  isLoading = signal(false);
  submitted = signal(false);
  showPassword = signal(false);
  showConfirmPassword = signal(false);
  inviteCodeRequired = signal(false);
  registerError = signal('');

  ngOnInit(): void {
    const token = this.str?.getItem(STORAGEENUMS.AUTH_TOKEN);
    const noRedirect =
      this.route?.snapshot?.queryParamMap?.get('noRedirect') === '1';
    if (token && !noRedirect) {
      this.router.navigate(['/']);
    }
  }

  togglePasswordVisibility(): void {
    this.showPassword.update((v) => !v);
  }

  toggleConfirmPasswordVisibility(): void {
    this.showConfirmPassword.update((v) => !v);
  }

  shouldShowError(controlName: string): boolean {
    const control = this.registerForm.get(controlName);
    return Boolean(
      control && control.invalid && (control.touched || control.dirty || this.submitted()),
    );
  }

  shouldShowMismatchError(): boolean {
    const confirm = this.registerForm.get('confirm_password');
    return Boolean(
      this.registerForm.errors?.['passwordMismatch'] &&
        confirm &&
        (confirm.touched || confirm.dirty || this.submitted()),
    );
  }

  submit(): void {
    this.submitted.set(true);
    this.registerForm.markAllAsTouched();
    this.registerError.set('');

    if (this.registerForm.invalid || this.isLoading()) {
      return;
    }

    const raw = this.registerForm.getRawValue();
    const registrationCode = String(raw.registration_code ?? '').trim();

    if (this.inviteCodeRequired() && !registrationCode) {
      this.registerError.set('Please enter your registration invite code.');
      return;
    }

    const payload: RegisterPayload = {
      first_name: String(raw.first_name ?? '').trim(),
      last_name: String(raw.last_name ?? '').trim(),
      email: String(raw.email ?? '').trim().toLowerCase(),
      password: String(raw.password ?? ''),
      confirm_password: String(raw.confirm_password ?? ''),
      organization_name: String(raw.organization_name ?? '').trim(),
    };

    if (this.inviteCodeRequired() && registrationCode) {
      payload.registration_code = registrationCode;
    }

    this.isLoading.set(true);
    let sessionPersisted = false;

    this.authService
      .register(payload)
      .pipe(
        switchMap((response) => {
          const data = response?.data;
          if (
            !response?.success ||
            !data?.access_token ||
            !data?.user?.id ||
            !data?.organization?.id
          ) {
            return throwError(() => new Error('INVALID_REGISTRATION_RESPONSE'));
          }

          this.authService.persistSession(data);
          sessionPersisted = true;
          return this.authService.hydratePermissions(true);
        }),
        finalize(() => this.isLoading.set(false)),
      )
      .subscribe({
        next: () => {
          this.toastr.success('Account created successfully', '', {
            timeOut: 2000,
            progressBar: true,
          });
          this.router.navigate(['/']);
        },
        error: (error: unknown) => {
          if (sessionPersisted) {
            this.authService.logout();
            this.registerError.set(
              'Your account was created, but we could not load your workspace permissions. Please sign in to continue.',
            );
            return;
          }

          this.registerError.set(this.mapRegistrationError(error));
        },
      });
  }

  private mapRegistrationError(error: unknown): string {
    if (!(error instanceof HttpErrorResponse)) {
      return 'Unable to complete registration due to an unexpected response. Please try again.';
    }

    if (error.status === 0) {
      return 'Unable to reach the server. Please check your connection and try again.';
    }

    const serverMessage =
      typeof error.error?.message === 'string' ? error.error.message.trim() : '';

    if (error.status === 400) {
      return this.isSafeValidationMessage(serverMessage)
        ? serverMessage
        : 'Please check your registration details and try again.';
    }

    if (error.status === 403) {
      if (/invite/i.test(serverMessage)) {
        const hadCode = Boolean(
          String(this.registerForm.get('registration_code')?.value ?? '').trim(),
        );
        this.inviteCodeRequired.set(true);
        return hadCode
          ? 'The registration invite code is invalid. Please check it and try again.'
          : 'An invite code is required to register. Enter your invite code and try again.';
      }

      return 'Registration is currently closed for this workspace. Please sign in or contact an administrator.';
    }

    if (error.status === 409) {
      return 'An account with this email address is already registered. Please sign in instead.';
    }

    if (error.status === 429) {
      const retryAfter = error.headers?.get('Retry-After');
      if (retryAfter) {
        return `Too many registration attempts. Please wait ${retryAfter} seconds and try again.`;
      }
      return 'Too many registration attempts. Please wait a few minutes and try again.';
    }

    return 'Something went wrong while creating your account. Please try again later.';
  }

  private isSafeValidationMessage(message: string): boolean {
    if (!message || message.length > 160) return false;
    return !/(sql|sequelize|postgres|stack|exception|select |insert |update |delete )/i.test(
      message,
    );
  }
}
