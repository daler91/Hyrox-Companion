import { AlertTriangle, Eye, EyeOff, Loader2 } from "lucide-react";
import { useState } from "react";

import { GarminIcon } from "@/components/icons/GarminIcon";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

interface GarminConnectFormProps {
  readonly email: string;
  readonly onEmailChange: (value: string) => void;
  readonly password: string;
  readonly onPasswordChange: (value: string) => void;
  readonly garminLoading: boolean;
  readonly isConnecting: boolean;
  readonly onConnect: () => void;
}

export function GarminConnectForm({
  email,
  onEmailChange,
  password,
  onPasswordChange,
  garminLoading,
  isConnecting,
  onConnect,
}: GarminConnectFormProps) {
  const [showPassword, setShowPassword] = useState(false);
  const canConnect = Boolean(email) && Boolean(password) && !isConnecting && !garminLoading;

  const passwordToggleLabel = showPassword ? "Hide password" : "Show password";

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (canConnect) onConnect();
  };

  const togglePasswordVisibility = () => {
    setShowPassword((prev) => !prev);
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-3 pt-2">
      <div className="rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-sm">
        <div className="flex items-start gap-2">
          <AlertTriangle
            className="h-4 w-4 mt-0.5 flex-shrink-0 text-amber-600"
            aria-hidden="true"
          />
          <div className="text-amber-900 dark:text-amber-200">
            <p className="font-medium">Garmin doesn&apos;t offer OAuth for end users.</p>
            <p className="mt-1">
              We have to log in with your email and password against Garmin&apos;s mobile API.
              Credentials are stored encrypted (AES-256-GCM) but this is materially less secure than
              OAuth. <strong>2-step verification is not supported</strong> - you&apos;ll need to
              disable it on Garmin temporarily to connect.
            </p>
          </div>
        </div>
      </div>

      <div className="space-y-2">
        <Label htmlFor="garmin-email">Garmin email</Label>
        <Input
          id="garmin-email"
          type="email"
          autoComplete="off"
          placeholder="you@example.com"
          value={email}
          onChange={(event) => onEmailChange(event.target.value)}
          disabled={isConnecting || garminLoading}
          required
          aria-required="true"
          data-testid="input-garmin-email"
        />
      </div>
      <div className="space-y-2">
        <Label htmlFor="garmin-password">Garmin password</Label>
        <div className="relative">
          <Input
            id="garmin-password"
            type={showPassword ? "text" : "password"}
            autoComplete="off"
            placeholder="********"
            value={password}
            onChange={(event) => onPasswordChange(event.target.value)}
            disabled={isConnecting || garminLoading}
            required
            aria-required="true"
            className="pr-10"
            data-testid="input-garmin-password"
          />
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="absolute right-0 top-0 h-full w-10 text-muted-foreground hover:text-foreground"
                  onClick={togglePasswordVisibility}
                  aria-label={passwordToggleLabel}
                  data-testid="button-toggle-password-visibility"
                >
                  {showPassword ? (
                    <EyeOff className="h-4 w-4" aria-hidden="true" />
                  ) : (
                    <Eye className="h-4 w-4" aria-hidden="true" />
                  )}
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                <p>{passwordToggleLabel}</p>
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </div>
      </div>
      <Button
        type="submit"
        variant="outline"
        size="sm"
        disabled={!canConnect}
        aria-busy={isConnecting}
        data-testid="button-connect-garmin"
      >
        {isConnecting ? (
          <Loader2 className="h-4 w-4 animate-spin mr-1.5" aria-hidden="true" />
        ) : (
          <GarminIcon className="h-4 w-4 mr-1.5 text-[#007CC3]" aria-hidden="true" />
        )}
        Connect Garmin
      </Button>
    </form>
  );
}
