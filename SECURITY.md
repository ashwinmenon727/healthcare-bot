# Security Policy

## 1. Overview

The Healthcare Bot project takes application security, user privacy, and data protection seriously.

This policy describes supported versions, vulnerability reporting procedures, and security practices followed by the project.

## 2. Supported Versions

Only actively maintained versions receive security updates.

| Version | Supported |
|---|---|
| Latest release | Yes |
| Development branch (main) | Yes |
| Older releases | No |

Security fixes will be prioritized for actively maintained versions.

## 3. Reporting a Vulnerability

If you discover a security vulnerability, please report it responsibly.

**Please do not:**
- Publicly disclose vulnerabilities before they are addressed.
- Access, modify, or expose another user's information.
- Upload sensitive patient information as proof of a vulnerability.
- Exploit vulnerabilities against production systems.

**Reporting procedure:**

1. Navigate to the repository's Security tab.
2. Use GitHub Private Vulnerability Reporting if enabled.
3. Provide a clear description of the vulnerability.
4. Include reproduction steps and potential impact.
5. Allow the maintainers reasonable time to investigate and resolve the issue.

Please avoid creating public GitHub issues for undisclosed security vulnerabilities.

## 4. Application Security Requirements

The application should follow these security principles:

### Authentication and Authorization
- Secure password hashing.
- JWT authentication with appropriate expiration.
- Role-based access control.
- Server-side authorization checks.
- Secure session management.

### Data Protection
- Encrypt sensitive data in transit using HTTPS.
- Protect sensitive information at rest.
- Never expose passwords, tokens, or API keys.
- Restrict access to patient-related information.
- Collect only the information necessary for application functionality.

### API Security
- Validate and sanitize incoming requests.
- Implement rate limiting.
- Configure appropriate CORS policies.
- Use secure HTTP headers.
- Prevent unauthorized access to protected endpoints.
- Avoid exposing internal errors and stack traces.

### Database Security
- Use parameterized queries or secure ORM operations.
- Apply least-privilege database permissions.
- Protect database credentials.
- Maintain secure backups.
- Prevent unauthorized data access or modification.

## 5. Healthcare Data Privacy

Healthcare-related information must be treated as sensitive.

The application should:

- Avoid logging personally identifiable health information.
- Restrict access to sensitive medical records.
- Prevent unauthorized disclosure of user information.
- Use appropriate data retention and deletion policies.
- Obtain appropriate consent before processing personal information.
- Ensure third-party integrations follow applicable privacy requirements.

Do not use real patient information in development or testing environments unless appropriately authorized and protected.

## 6. Secrets Management

- Never commit `.env` files.
- Keep API keys and credentials outside source code.
- Use environment variables or an appropriate secrets manager.
- Rotate compromised credentials immediately.
- Maintain a sanitized `.env.example` file.

## 7. Dependency Security

- Regularly update project dependencies.
- Monitor security advisories.
- Remove unnecessary packages.
- Review dependency changes before deployment.
- Run automated dependency vulnerability scans.

## 8. Security Testing

Before production deployment, perform:

- Authentication and authorization testing.
- API security testing.
- Input validation testing.
- SQL injection testing.
- Cross-site scripting testing.
- Access control testing.
- Dependency vulnerability scanning.
- Sensitive information exposure checks.

All security testing must be performed on systems you own or have permission to test.

## 9. Responsible Disclosure

We appreciate responsible security researchers who help improve this project.

Security reports will be reviewed and investigated by the maintainers.

Please allow sufficient time for vulnerabilities to be verified and addressed before public disclosure.

## 10. Disclaimer

This security policy describes intended security practices.

It does not constitute a certification of compliance with HIPAA, GDPR, India's Digital Personal Data Protection Act, or any other regulatory framework.

Compliance must be independently assessed based on the application's deployment, data processing activities, and applicable legal requirements.
