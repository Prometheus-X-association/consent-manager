const template = (vars: { [key: string]: string }) => `<!DOCTYPE html>
<html lang="en">
    <head>
        <meta charset="UTF-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <title>Consent validation</title>
        <style>
            body {
                font-family: Arial, sans-serif;
                background-color: #f4f4f4;
                padding: 20px;
            }
            .container {
                max-width: 600px;
                margin: 0 auto;
                background-color: #ffffff;
                padding: 20px;
                border-radius: 5px;
                box-shadow: 0 2px 5px rgba(0, 0, 0, 0.1);
            }
            h1 {
                color: #333;
            }
            p {
                color: #666;
            }
        </style>
    </head>
    <body>
        <div class="container">
            <h4>Verify your consent request</h4>
            <p>A consent grant attempt has been triggered using this email. Was it you ? <br/>
            <br/>

            If it was you, click the button below to confirm the consent grant. or copy the following url and paste in in your browser: <br/>
            <a href='${vars.url}'>${vars.url}</a>
            </p>

            <a href='${vars.url}' style="display:inline-block; background-color:#0056b3; color:#ffffff; padding:12px 24px; border-radius:5px; text-decoration:none; font-weight:bold;"><span style="color:#ffffff;">Confirm Consent</span></a>
        </div>
    </body>
</html>
`;

export default template;
